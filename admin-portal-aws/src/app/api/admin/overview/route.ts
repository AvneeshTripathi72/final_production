import { NextResponse } from 'next/server';
import { scanItems } from '@/lib/aws/dynamo';
import { normalizeArtistRecord } from '@/lib/adapters/artistAdapter';
import { resolveMediaUrl } from '@/lib/media';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const [artistsRes, bookingsRes, adminsRes] = await Promise.allSettled([
      scanItems('artists', {}),
      scanItems('bookings', {}),
      scanItems('admins', {}),
    ]);

    const rawArtists = artistsRes.status === 'fulfilled' ? artistsRes.value : [];
    const rawBookings = bookingsRes.status === 'fulfilled' ? bookingsRes.value : [];
    const rawAdmins = adminsRes.status === 'fulfilled' ? adminsRes.value : [];

    const artists = rawArtists.map((a: any) => normalizeArtistRecord(a));
    const popularArtists = artists.filter((a: any) => a.is_trending || a.is_artist_of_month).length;

    const langSet = new Set<string>();
    for (const a of artists) {
      const langs = Array.isArray(a.languages)
        ? a.languages
        : String(a.languages || a.language || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      langs.forEach((l: string) => langSet.add(l));
    }

    const recentArtists = [...artists]
      .sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
      .slice(0, 10)
      .map((a: any) => ({
        id: a.id,
        name: a.name,
        category: a.category || 'Artist',
        city: a.city || '',
        state: a.state || '',
        avatarUrl: resolveMediaUrl(a.profile_image || a.avatarUrl || a.cover_image_url),
        status: a.is_visible === false ? 'hidden' : 'live',
        createdAt: a.created_at || new Date().toISOString(),
      }));

    const pendingRequests = rawBookings.filter((b: any) => !b.status || b.status === 'pending').length;

    return NextResponse.json({
      success: true,
      data: {
        stats: {
          totalArtists: artists.length,
          popularArtists,
          uniqueLanguages: langSet.size,
          activeAdmins: rawAdmins.length,
          totalBookings: rawBookings.length,
          pendingRequests,
        },
        recentArtists,
      },
    });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || 'Failed to load overview' },
      { status: 500 }
    );
  }
}
