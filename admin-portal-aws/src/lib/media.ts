const CLOUDFRONT_BASE =
  process.env.NEXT_PUBLIC_CLOUDFRONT_URL || 'https://d2yhj5guownair.cloudfront.net';

const FALLBACK_IMAGE = '/assets/home/profile/featured-harshit-jeqa.png';

/**
 * Resolves any S3 key, legacy S3 URL, CloudFront URL, or local path
 * into a reliable, browser-loadable image/media URL.
 */
export function resolveMediaUrl(keyOrUrl?: string | null): string {
  if (!keyOrUrl || typeof keyOrUrl !== 'string') return FALLBACK_IMAGE;
  const raw = keyOrUrl.trim();
  if (!raw || raw === 'null' || raw === 'undefined') return FALLBACK_IMAGE;

  // Already a local public asset or data URI
  if (raw.startsWith('/') || raw.startsWith('data:')) return raw;

  // Normalize legacy Sydney/Mumbai S3 URLs to CloudFront
  const s3Match = raw.match(
    /^https?:\/\/(?:magnevents-media(?:-in)?\.s3[^/]*\.amazonaws\.com|s3\.[^/]+\.amazonaws\.com\/magnevents-media(?:-in)?)\/(.+)$/i
  );
  if (s3Match && s3Match[1]) {
    return `${CLOUDFRONT_BASE}/${s3Match[1].replace(/^\/+/, '')}`;
  }

  // Already an external https:// URL (e.g. CloudFront or Google)
  if (/^https?:\/\//i.test(raw)) return raw;

  // Raw S3 object key (e.g. "artists/..." or "assets/...")
  return `${CLOUDFRONT_BASE}/${raw.replace(/^\/+/, '')}`;
}
