import { cache } from 'react';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { supabasePublic } from '@/app/utils/supabasePublic';
import { scanItems } from '@/lib/aws/dynamo';
import { dynamoClient } from '@/lib/aws/index';
import { findArtistBySlugOrId } from '@/app/utils/artistLookup';
import { sanitizePublicArtistRow } from '@/app/utils/publicArtistQuery';

const PUBLIC_BOOKING_TABLE =
  process.env.DYNAMODB_PUBLIC_BOOKING_TABLE || 'magnevents-public-booking';

const CLOUDFLARE_BASE =
  process.env.NEXT_PUBLIC_CLOUDFLARE_BASE_URL ||
  'https://customer-placeholder.cloudflarestream.com/';

function constructCloudflareUrl(url) {
  if (!url) return '';
  if (url.startsWith('http')) return url;
  return `${CLOUDFLARE_BASE}${url}/watch`;
}

async function fetchPublicBookingArtist(artistId) {
  if (!artistId) return null;
  try {
    const res = await dynamoClient.send(
      new GetCommand({
        TableName: PUBLIC_BOOKING_TABLE,
        Key: { PK: `ARTIST#${artistId}`, SK: 'PUBLIC_PROFILE' },
      })
    );
    return res.Item || null;
  } catch (err) {
    console.error('[artistProfileData] public-booking lookup error:', err?.message || err);
    return null;
  }
}

/**
 * Deduplicated per-request lookup shared between ArtistLayout (`generateMetadata` + layout)
 * and ArtistProfilePage. Returns ONLY PII-free sanitized artist fields (`public_alias`, `slug`, scrubbed `bio`).
 */
export const getCachedArtistProfile = cache(async (rawId) => {
  if (!rawId) return null;
  try {
    const target = String(rawId).trim().toLowerCase();
    const allArtists = await scanItems('artists', {}).catch(() => []);
    const matched = (allArtists || []).find((a) => {
      const candidates = [a.id, a.slug, a.public_slug, a.public_code, a.artist_no]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase());
      if (candidates.includes(target)) return true;
      const aliasSlug = String(a.public_alias || a.alias || a.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      return aliasSlug && target.startsWith(aliasSlug);
    });
    let raw =
      matched ||
      (await findArtistBySlugOrId(supabasePublic, rawId)) ||
      (allArtists && allArtists.length > 0 ? allArtists[0] : null);

    if (
      raw?.id &&
      !raw.video_url &&
      !raw.cloudflare_video_url &&
      !(Array.isArray(raw.youtube_links) && raw.youtube_links.length > 0)
    ) {
      const pub = await fetchPublicBookingArtist(raw.id);
      if (pub) {
        raw = {
          ...raw,
          video_url: raw.video_url || pub.video_url || pub.youtube_url || '',
          cloudflare_video_url: raw.cloudflare_video_url || pub.cloudflare_video_url || '',
          youtube_links:
            Array.isArray(raw.youtube_links) && raw.youtube_links.length > 0
              ? raw.youtube_links
              : Array.isArray(pub.youtube_links)
                ? pub.youtube_links
                : [],
        };
      }
    }

    return sanitizePublicArtistRow(raw);
  } catch (err) {
    console.error('[artistProfileData] getCachedArtistProfile error:', err?.message || err);
    return null;
  }
});

/**
 * Fetches performance videos for the resolved artist with a strict cap for fast SSR.
 */
export async function fetchArtistStageVideos(artist) {
  if (!artist) return [];

  const allVids = [];
  if (artist.cloudflare_video_url) {
    const cfUrls = artist.cloudflare_video_url
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);
    cfUrls.forEach((url, idx) => {
      allVids.push({ id: `cf-${idx}`, video_url: constructCloudflareUrl(url) });
    });
  }

  const searchTerm = (artist.public_alias || artist.alias || '')
    .replace(/[%_,()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let dbVids = [];
  if (searchTerm.length >= 2) {
    try {
      const { data, error } = await supabasePublic
        .from('service_videos')
        .select('id, topic, category, video_url')
        .or(`user_name.ilike.%${searchTerm}%,artistName.ilike.%${searchTerm}%`)
        .limit(12);

      if (!error && Array.isArray(data)) {
        dbVids = data;
      }
    } catch (err) {
      console.error('[artistProfileData] fetchArtistStageVideos error:', err?.message || err);
    }
  }

  if (dbVids.length > 0) {
    allVids.push(...dbVids);
  } else {
    const fallbackUrl = artist.video_url || artist.youtube_url || '';
    if (fallbackUrl) {
      const ytUrls = String(fallbackUrl)
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      ytUrls.forEach((url, idx) => {
        allVids.push({ id: `yt-${idx}`, video_url: url });
      });
    } else if (Array.isArray(artist.youtube_links) && artist.youtube_links.length > 0) {
      artist.youtube_links
        .map((u) => (typeof u === 'string' ? u.trim() : u?.url || ''))
        .filter(Boolean)
        .forEach((url, idx) => {
          allVids.push({ id: `yt-link-${idx}`, video_url: url });
        });
    }
  }

  return allVids;
}
