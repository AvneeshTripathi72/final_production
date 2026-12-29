#!/usr/bin/env python3
"""
Audit, rename, and synchronize Magnevents artist assets, video filenames, and
S3 object keys across Amazon DynamoDB and Amazon S3 using each asset's related
Artist Name.

Safety guarantees:
  - Defaults to --dry-run (no live S3 or DynamoDB writes).
  - Follows strict Copy -> Verify (size/ETag) -> DynamoDB Update -> Optional Delete order.
  - Checks target S3 key collisions before copying.
  - Paginates DynamoDB (LastEvaluatedKey) and S3 (ContinuationToken).
  - Retries throttling errors with exponential backoff.
  - Writes JSON + CSV rollback audit logs for every planned/applied change.

Usage:
  python3 scripts/rename-artist-assets.py --dry-run
  python3 scripts/rename-artist-assets.py --execute
  python3 scripts/rename-artist-assets.py --execute --delete-old

Optional env/CLI overrides:
  --region ap-south-1
  --bucket magnevents-media-in
  --prefix artists/
  --profile magnevents
  --out-dir ./audit-logs
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import quote, unquote, urlparse

try:
    import boto3
    from botocore.exceptions import ClientError
except ImportError:
    print("ERROR: boto3 is required. Install with: pip install boto3", file=sys.stderr)
    sys.exit(1)

# ---------------------------------------------------------------------------
# Default configuration for Magnevents Mumbai (ap-south-1)
# ---------------------------------------------------------------------------
DEFAULT_REGION = "ap-south-1"
DEFAULT_BUCKET = "magnevents-media-in-051383283274"
DEFAULT_PREFIX = "artists/"

DEFAULT_ARTISTS_TABLE = "magnevents_artists"
DEFAULT_PUBLIC_BOOKING_TABLE = "magnevents-public-booking"

THROTTLE_CODES = {
    "ProvisionedThroughputExceededException",
    "ThrottlingException",
    "RequestLimitExceeded",
    "SlowDown",
    "TooManyRequestsException",
}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def retry_with_backoff(fn: Callable[[], Any], max_retries: int = 6, base_delay: float = 0.5) -> Any:
    """Execute an AWS SDK call with exponential backoff on throttling errors."""
    for attempt in range(max_retries):
        try:
            return fn()
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code in THROTTLE_CODES and attempt < max_retries - 1:
                sleep_s = base_delay * (2 ** attempt)
                print(f"  [THROTTLE] {code} - retrying in {sleep_s:.1f}s (attempt {attempt + 1}/{max_retries})")
                time.sleep(sleep_s)
                continue
            raise


def slugify(text: str, sep: str = "-") -> str:
    """
    Convert an artist name, title, or filename stem into a clean, URL-safe slug.
    Example: "A. R. Rahman" -> "a-r-rahman"
    """
    if not text:
        return ""
    value = text.lower().strip()
    value = re.sub(r"[^a-z0-9]+", sep, value)
    value = re.sub(rf"{re.escape(sep)}+", sep, value)
    return value.strip(sep)


def short_hash(value: str, length: int = 6) -> str:
    return hashlib.sha1(value.encode("utf-8")).hexdigest()[:length]


def extract_s3_key(url_or_key: str, bucket: str) -> Optional[str]:
    """
    Return the S3 object key if url_or_key belongs to the target bucket
    (or is a bare relative S3 key). Return None for external URLs (YouTube, R2, etc.).
    """
    if not url_or_key or not isinstance(url_or_key, str):
        return None
    raw = url_or_key.strip()
    if not raw:
        return None

    if raw.startswith("http://") or raw.startswith("https://"):
        parsed = urlparse(raw)
        host = parsed.netloc.lower()
        path = unquote(parsed.path.lstrip("/"))
        # Virtual-hosted style: <bucket>.s3.<region>.amazonaws.com/<key>
        if host.startswith(f"{bucket.lower()}.s3"):
            return path
        # Path style: s3.<region>.amazonaws.com/<bucket>/<key>
        if host.startswith("s3.") and path.startswith(f"{bucket}/"):
            return path[len(bucket) + 1 :]
        return None

    if raw.startswith("s3://"):
        prefix = f"s3://{bucket}/"
        if raw.startswith(prefix):
            return raw[len(prefix) :]
        return None

    # Ignore site-relative Next.js public assets like /assets/home/profile/...
    if raw.startswith("/"):
        return None

    return raw


def build_s3_url(bucket: str, region: str, key: str) -> str:
    encoded_key = quote(key, safe="/-_.~")
    return f"https://{bucket}.s3.{region}.amazonaws.com/{encoded_key}"


def determine_asset_folder(ext: str, field_name: str) -> str:
    ext_l = ext.lower()
    field_l = field_name.lower()
    if ext_l in {".mp4", ".mov", ".webm", ".mkv", ".m3u8", ".ts", ".vtt"} or "video" in field_l:
        return "videos"
    if ext_l in {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif"} or "image" in field_l or "cover" in field_l or "thumb" in field_l:
        return "images"
    return "assets"


def build_target_key(
    prefix: str,
    artist_name: str,
    source_key: str,
    unique_id: str,
    field_name: str,
    used_keys: Set[str],
) -> str:
    base_prefix = prefix.strip("/")
    artist_slug = slugify(artist_name) or "unknown-artist"
    orig_name = os.path.basename(source_key)
    stem, ext = os.path.splitext(orig_name)
    stem_slug = slugify(stem) or "asset"
    folder = determine_asset_folder(ext, field_name)
    uid_slug = slugify(unique_id) or short_hash(source_key)

    candidate = f"{base_prefix}/{artist_slug}/{folder}/{artist_slug}_{stem_slug}_{uid_slug}{ext}"
    seq = 1
    while candidate in used_keys:
        seq += 1
        candidate = f"{base_prefix}/{artist_slug}/{folder}/{artist_slug}_{stem_slug}_{uid_slug}_{seq}{ext}"
    used_keys.add(candidate)
    return candidate


# ---------------------------------------------------------------------------
# AWS Scanning & Caching
# ---------------------------------------------------------------------------
def scan_all_items(ddb_table: Any) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    kwargs: Dict[str, Any] = {}
    while True:
        res = retry_with_backoff(lambda: ddb_table.scan(**kwargs))
        items.extend(res.get("Items", []))
        last_key = res.get("LastEvaluatedKey")
        if not last_key:
            break
        kwargs["ExclusiveStartKey"] = last_key
    return items


def list_all_s3_keys(s3_client: Any, bucket: str) -> Dict[str, Dict[str, Any]]:
    objects: Dict[str, Dict[str, Any]] = {}
    kwargs: Dict[str, Any] = {"Bucket": bucket}
    while True:
        res = retry_with_backoff(lambda: s3_client.list_objects_v2(**kwargs))
        for obj in res.get("Contents", []):
            objects[obj["Key"]] = {
                "Size": obj.get("Size", 0),
                "ETag": (obj.get("ETag") or "").strip('"'),
            }
        if not res.get("IsTruncated"):
            break
        kwargs["ContinuationToken"] = res["NextContinuationToken"]
    return objects


def build_artist_cache(ddb_resource: Any, artists_table_name: str) -> Dict[str, str]:
    """Build an in-memory map of artist_id -> artist_name."""
    cache: Dict[str, str] = {}
    table = ddb_resource.Table(artists_table_name)
    for item in scan_all_items(table):
        aid = str(item.get("id") or "").strip()
        name = (
            item.get("stage_name")
            or item.get("public_alias")
            or item.get("alias")
            or item.get("name")
            or ""
        ).strip()
        if aid and name:
            cache[aid] = name
    return cache


# ---------------------------------------------------------------------------
# S3 Copy -> Verify -> Delete
# ---------------------------------------------------------------------------
def copy_and_verify_s3(
    s3_client: Any,
    bucket: str,
    old_key: str,
    new_key: str,
) -> Tuple[bool, str]:
    """Copy an S3 object preserving metadata/content-type/tags and verify size & ETag."""
    # Check collision before copying
    try:
        retry_with_backoff(lambda: s3_client.head_object(Bucket=bucket, Key=new_key))
        return False, f"COLLISION: target key already exists ({new_key})"
    except ClientError as exc:
        if exc.response.get("Error", {}).get("Code") not in ("404", "NoSuchKey", "NotFound"):
            return False, f"HEAD_ERROR: {exc}"

    src_head = retry_with_backoff(lambda: s3_client.head_object(Bucket=bucket, Key=old_key))
    copy_kwargs: Dict[str, Any] = {
        "Bucket": bucket,
        "Key": new_key,
        "CopySource": {"Bucket": bucket, "Key": old_key},
        "MetadataDirective": "COPY",
        "TaggingDirective": "COPY",
    }
    if src_head.get("ContentType"):
        copy_kwargs["ContentType"] = src_head["ContentType"]

    retry_with_backoff(lambda: s3_client.copy_object(**copy_kwargs))

    dst_head = retry_with_backoff(lambda: s3_client.head_object(Bucket=bucket, Key=new_key))
    src_size = src_head.get("ContentLength")
    dst_size = dst_head.get("ContentLength")
    src_etag = (src_head.get("ETag") or "").strip('"')
    dst_etag = (dst_head.get("ETag") or "").strip('"')

    if src_size != dst_size:
        return False, f"VERIFY_FAILED: size mismatch ({src_size} vs {dst_size})"
    if src_etag and dst_etag and src_etag != dst_etag:
        return False, f"VERIFY_FAILED: ETag mismatch ({src_etag} vs {dst_etag})"

    return True, "COPIED_AND_VERIFIED"


# ---------------------------------------------------------------------------
# Main Audit & Migration Logic
# ---------------------------------------------------------------------------
MEDIA_FIELDS = (
    "cover_image_url",
    "profile_image_url",
    "video_url",
    "cloudflare_video_url",
    "thumbnail_url",
    "thumbnailKey",
    "s3Key",
    "s3Url",
    "fileName",
)


def process_table(
    ddb_resource: Any,
    s3_client: Any,
    table_name: str,
    key_names: Tuple[str, ...],
    bucket: str,
    region: str,
    prefix: str,
    artist_cache: Dict[str, str],
    s3_objects: Dict[str, Dict[str, Any]],
    used_keys: Set[str],
    referenced_old_keys: Set[str],
    execute: bool,
    delete_old: bool,
    audit_rows: List[Dict[str, Any]],
    stats: Dict[str, int],
    unlinked_assets: List[Dict[str, Any]],
) -> None:
    print(f"\n[SCAN] DynamoDB table: {table_name}")
    table = ddb_resource.Table(table_name)
    items = scan_all_items(table)
    stats["ddb_items_scanned"] += len(items)
    print(f"  Found {len(items)} items.")

    for item in items:
        item_key = {k: item[k] for k in key_names if k in item}
        if len(item_key) != len(key_names):
            continue

        # Resolve artist name (direct or via cache)
        artist_id = str(item.get("artistId") or item.get("artist_id") or item.get("id") or "").strip()
        artist_name = (
            item.get("artistName")
            or item.get("stage_name")
            or item.get("public_alias")
            or item.get("alias")
            or item.get("name")
            or artist_cache.get(artist_id, "")
        )
        artist_name = str(artist_name).strip()

        uid = short_hash(f"{table_name}:{json.dumps(item_key, default=str, sort_keys=True)}")
        updates: Dict[str, Any] = {}
        old_state: Dict[str, Any] = {}

        for field in MEDIA_FIELDS:
            raw_val = item.get(field)
            if not raw_val or not isinstance(raw_val, str):
                continue

            old_key = extract_s3_key(raw_val, bucket)
            if not old_key:
                continue

            referenced_old_keys.add(old_key)

            if not artist_name:
                stats["unlinked_assets"] += 1
                unlinked_assets.append({
                    "table": table_name,
                    "key": item_key,
                    "field": field,
                    "s3_key": old_key,
                })
                continue

            stats["matched_assets"] += 1
            new_key = build_target_key(prefix, artist_name, old_key, uid, field, used_keys)
            if new_key == old_key:
                continue

            new_val = new_key if field in ("s3Key", "thumbnailKey", "fileName") else build_s3_url(bucket, region, new_key)
            status = "PLANNED_DRY_RUN"

            if old_key not in s3_objects:
                status = "MISSING_IN_S3"
                stats["errors"] += 1
                audit_rows.append({
                    "table": table_name,
                    "item_key": json.dumps(item_key, default=str),
                    "artist_name": artist_name,
                    "field": field,
                    "old_db_value": raw_val,
                    "new_db_value": new_val,
                    "old_s3_key": old_key,
                    "new_s3_key": new_key,
                    "status": status,
                })
                continue

            if new_key in s3_objects:
                status = "SKIPPED_COLLISION"
                stats["skipped_collisions"] += 1
                audit_rows.append({
                    "table": table_name,
                    "item_key": json.dumps(item_key, default=str),
                    "artist_name": artist_name,
                    "field": field,
                    "old_db_value": raw_val,
                    "new_db_value": new_val,
                    "old_s3_key": old_key,
                    "new_s3_key": new_key,
                    "status": status,
                })
                continue

            if execute:
                ok, copy_status = copy_and_verify_s3(s3_client, bucket, old_key, new_key)
                if not ok:
                    if copy_status.startswith("COLLISION"):
                        stats["skipped_collisions"] += 1
                    else:
                        stats["errors"] += 1
                    audit_rows.append({
                        "table": table_name,
                        "item_key": json.dumps(item_key, default=str),
                        "artist_name": artist_name,
                        "field": field,
                        "old_db_value": raw_val,
                        "new_db_value": new_val,
                        "old_s3_key": old_key,
                        "new_s3_key": new_key,
                        "status": copy_status,
                    })
                    continue
                stats["s3_copied_verified"] += 1
                status = copy_status

            old_state[field] = raw_val
            updates[field] = new_val
            audit_rows.append({
                "table": table_name,
                "item_key": json.dumps(item_key, default=str),
                "artist_name": artist_name,
                "field": field,
                "old_db_value": raw_val,
                "new_db_value": new_val,
                "old_s3_key": old_key,
                "new_s3_key": new_key,
                "status": status,
            })

            print(f"  {artist_name} | {field}: {old_key} -> {new_key} | {status}")

        # Update DynamoDB ONLY after all S3 copies for this item succeeded
        if execute and updates:
            expr_names = {f"#f{i}": k for i, k in enumerate(updates.keys())}
            expr_vals = {f":v{i}": v for i, v in enumerate(updates.values())}
            set_expr = "SET " + ", ".join(f"#f{i} = :v{i}" for i in range(len(updates)))
            retry_with_backoff(
                lambda: table.update_item(
                    Key=item_key,
                    UpdateExpression=set_expr,
                    ExpressionAttributeNames=expr_names,
                    ExpressionAttributeValues=expr_vals,
                )
            )
            stats["ddb_items_updated"] += 1

            # Delete old S3 objects ONLY after DynamoDB update succeeds and --delete-old is set
            if delete_old:
                for field, raw_old in old_state.items():
                    old_key = extract_s3_key(raw_old, bucket)
                    if old_key and old_key in s3_objects:
                        retry_with_backoff(lambda k=old_key: s3_client.delete_object(Bucket=bucket, Key=k))
                        stats["s3_old_deleted"] += 1


def write_audit_logs(
    out_dir: Path,
    audit_rows: List[Dict[str, Any]],
    unlinked_assets: List[Dict[str, Any]],
    orphaned_s3_keys: List[str],
    stats: Dict[str, int],
) -> Tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    json_path = out_dir / f"artist-asset-rename-audit-{ts}.json"
    csv_path = out_dir / f"artist-asset-rename-audit-{ts}.csv"

    with json_path.open("w", encoding="utf-8") as f:
        json.dump(
            {
                "timestamp": ts,
                "stats": stats,
                "changes": audit_rows,
                "unlinked_assets": unlinked_assets,
                "orphaned_s3_keys": orphaned_s3_keys,
            },
            f,
            indent=2,
        )

    fieldnames = [
        "table",
        "item_key",
        "artist_name",
        "field",
        "old_db_value",
        "new_db_value",
        "old_s3_key",
        "new_s3_key",
        "status",
    ]
    with csv_path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(audit_rows)

    return json_path, csv_path


def main() -> int:
    parser = argparse.ArgumentParser(description="Rename artist assets/videos across DynamoDB and S3.")
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--dry-run", action="store_true", default=True, help="Preview changes without writing (default).")
    mode_group.add_argument("--execute", action="store_true", help="Copy/verify S3 objects and update DynamoDB items.")
    parser.add_argument("--delete-old", action="store_true", help="Delete old S3 keys after verify + DB update (requires --execute).")
    parser.add_argument("--region", default=DEFAULT_REGION)
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--prefix", default=DEFAULT_PREFIX)
    parser.add_argument("--profile", default=None, help="Optional AWS CLI profile name.")
    parser.add_argument("--out-dir", default="./audit-logs")
    args = parser.parse_args()

    execute = bool(args.execute)
    delete_old = bool(args.delete_old and execute)
    mode_label = "EXECUTE (delete-old ON)" if delete_old else ("EXECUTE (keep old)" if execute else "DRY_RUN")

    print("=" * 68)
    print(f"  Magnevents Artist Asset Rename Utility | Mode: {mode_label}")
    print(f"  Region: {args.region} | Bucket: {args.bucket} | Prefix: {args.prefix}")
    print("=" * 68)

    session = boto3.Session(profile_name=args.profile, region_name=args.region) if args.profile else boto3.Session(region_name=args.region)
    ddb_resource = session.resource("dynamodb")
    s3_client = session.client("s3")

    print("[INIT] Caching artist names from DynamoDB...")
    artist_cache = build_artist_cache(ddb_resource, DEFAULT_ARTISTS_TABLE)
    print(f"  Cached {len(artist_cache)} artists.")

    print(f"[INIT] Listing S3 objects in s3://{args.bucket} ...")
    s3_objects = list_all_s3_keys(s3_client, args.bucket)
    print(f"  Found {len(s3_objects)} S3 objects.")

    stats = {
        "ddb_items_scanned": 0,
        "matched_assets": 0,
        "s3_copied_verified": 0,
        "ddb_items_updated": 0,
        "s3_old_deleted": 0,
        "unlinked_assets": 0,
        "skipped_collisions": 0,
        "orphaned_s3_files": 0,
        "errors": 0,
    }
    audit_rows: List[Dict[str, Any]] = []
    unlinked_assets: List[Dict[str, Any]] = []
    used_keys: Set[str] = set()
    referenced_old_keys: Set[str] = set()

    table_configs = [
        (DEFAULT_ARTISTS_TABLE, ("id",)),
        (DEFAULT_PUBLIC_BOOKING_TABLE, ("PK", "SK")),
    ]
    for tbl, keys in table_configs:
        process_table(
            ddb_resource=ddb_resource,
            s3_client=s3_client,
            table_name=tbl,
            key_names=keys,
            bucket=args.bucket,
            region=args.region,
            prefix=args.prefix,
            artist_cache=artist_cache,
            s3_objects=s3_objects,
            used_keys=used_keys,
            referenced_old_keys=referenced_old_keys,
            execute=execute,
            delete_old=delete_old,
            audit_rows=audit_rows,
            stats=stats,
            unlinked_assets=unlinked_assets,
        )

    orphaned_s3_keys = sorted(k for k in s3_objects if k not in referenced_old_keys)
    stats["orphaned_s3_files"] = len(orphaned_s3_keys)

    json_path, csv_path = write_audit_logs(Path(args.out_dir), audit_rows, unlinked_assets, orphaned_s3_keys, stats)

    print("\n" + "=" * 68)
    print("  FINAL SUMMARY")
    print("=" * 68)
    for k, v in stats.items():
        print(f"  {k:<22}: {v}")
    print(f"\n  Audit JSON : {json_path}")
    print(f"  Audit CSV  : {csv_path}")
    print("=" * 68)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
