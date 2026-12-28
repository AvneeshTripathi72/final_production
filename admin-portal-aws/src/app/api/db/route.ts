import { NextRequest, NextResponse } from 'next/server';
import { scanItems, putItem, updateItem, deleteItem } from '@/lib/aws/dynamo';
import { normalizeArtistRecord } from '@/lib/adapters/artistAdapter';
import {
  listAllEmailLogs,
  findEmailById,
  deleteEmailById,
  updateEmailById,
  logEmailToDynamo,
} from '@/lib/aws/emailLogs';

export const dynamic = 'force-dynamic';

const TABLE_MAP: Record<string, string> = {
  artists: 'artists',
  artist_requests: 'artists',
  performer_applications: 'artists',
  bookings: 'bookings',
  requests: 'bookings',
  client_requests: 'bookings',
  analytics: 'analytics_events',
  analytics_events: 'analytics_events',
  emails: 'analytics_events',
  campaigns: 'campaigns',
  campaign_offers: 'campaigns',
  admins: 'admins',
  admin_approvals: 'admins',
  profiles: 'admins',
};

function resolveTable(table: string): string {
  return TABLE_MAP[table] || 'settings';
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      table,
      action = 'select',
      filters = [],
      order,
      limit,
      payload,
      key,
      id,
      includeBody,
      filterType,
      startDate,
      endDate,
    } = body;
    if (!table) {
      return NextResponse.json({ data: [], error: { message: 'Missing table' }, count: 0 }, { status: 400 });
    }

    if (table === 'emails') {
      if (action === 'insert' && payload) {
        const item = Array.isArray(payload) ? payload[0] : payload;
        const saved = await logEmailToDynamo({
          booking_id: item.booking_id ?? null,
          recipient_email: item.recipient_email || '',
          subject: item.subject || '(No Subject)',
          body: item.body || '',
          email_type: item.email_type || 'custom',
          status: item.status || 'sent',
          error_message: item.error_message ?? null,
          sent_at: item.sent_at || item.created_at,
        });
        return NextResponse.json({ data: [saved], error: null, count: 1 });
      }

      if (action === 'update' && payload && (id || key?.id || key?.pk || key?.PK)) {
        const targetId = String(id || key?.id || key?.pk || key?.PK);
        const updated = await updateEmailById(targetId, payload);
        return NextResponse.json({ data: updated ? [updated] : [], error: null, count: updated ? 1 : 0 });
      }

      if (action === 'delete' && (id || key)) {
        await deleteEmailById(id ? String(id) : undefined, key);
        return NextResponse.json({ data: [], error: null, count: 0 });
      }

      if (id) {
        const single = await findEmailById(String(id));
        return NextResponse.json({
          data: single ? [single] : [],
          error: null,
          count: single ? 1 : 0,
        });
      }

      const startMs = startDate ? new Date(startDate).getTime() : undefined;
      const endMs = endDate ? new Date(endDate).getTime() : undefined;
      let emailRows = await listAllEmailLogs({
        includeBody: includeBody === true,
        filterType,
        startMs: Number.isFinite(startMs) ? startMs : undefined,
        endMs: Number.isFinite(endMs) ? endMs : undefined,
      });

      if (Array.isArray(filters) && filters.length > 0) {
        emailRows = emailRows.filter((item: any) =>
          filters.every((f: any) => {
            if (f.op === 'eq') return item[f.col] === f.val;
            if (f.op === 'neq') return item[f.col] !== f.val;
            return true;
          })
        );
      }

      const orderCol = order?.col || 'sent_at';
      const asc = order?.col ? order.ascending !== false : false;
      emailRows.sort((a: any, b: any) => {
        const va = a[orderCol] ?? '';
        const vb = b[orderCol] ?? '';
        if (va < vb) return asc ? -1 : 1;
        if (va > vb) return asc ? 1 : -1;
        return 0;
      });

      const totalCount = emailRows.length;
      if (typeof limit === 'number' && limit > 0) {
        emailRows = emailRows.slice(0, limit);
      }

      return NextResponse.json({ data: emailRows, error: null, count: totalCount });
    }

    const dynamoTable = resolveTable(table);

    if (action === 'insert' && payload) {
      const item = Array.isArray(payload) ? payload[0] : payload;
      const saved = await putItem(dynamoTable, {
        ...item,
        id: item.id || `${table}_${Date.now()}`,
        created_at: item.created_at || new Date().toISOString(),
      });
      return NextResponse.json({ data: [saved], error: null, count: 1 });
    }

    if (action === 'update' && payload && key) {
      const updated = await updateItem(dynamoTable, key, payload);
      return NextResponse.json({ data: [updated], error: null, count: 1 });
    }

    if (action === 'delete' && key) {
      await deleteItem(dynamoTable, key);
      return NextResponse.json({ data: [], error: null, count: 0 });
    }

    let items = await scanItems(dynamoTable, {});

    if (dynamoTable === 'artists') {
      items = items.map((item: any) => normalizeArtistRecord(item));
    }

    if (dynamoTable === 'bookings') {
      const rawArtists = await scanItems('artists', {});
      const artistMap = new Map<string, any>();
      for (const a of rawArtists) {
        const norm = normalizeArtistRecord(a);
        if (norm.id) artistMap.set(String(norm.id), norm);
        if (norm.slug) artistMap.set(String(norm.slug).toLowerCase(), norm);
        if (norm.public_code) artistMap.set(String(norm.public_code).toLowerCase(), norm);
      }
      items = items.map((b: any) => {
        const aid = b.artist_id || b.artistId || b.artistSlug || '';
        const matched = artistMap.get(String(aid)) || artistMap.get(String(aid).toLowerCase()) || null;
        if (matched && !b.artists) {
          return {
            ...b,
            artists: {
              id: matched.id,
              name: matched.name,
              profile_image: matched.profile_image,
              is_trending: matched.is_trending,
              is_artist_of_month: matched.is_artist_of_month,
            },
          };
        }
        return b;
      });
    }

    // Apply simple equality filters if provided
    if (Array.isArray(filters) && filters.length > 0) {
      items = items.filter((item: any) =>
        filters.every((f: any) => {
          if (f.op === 'eq') return item[f.col] === f.val;
          if (f.op === 'neq') return item[f.col] !== f.val;
          return true;
        })
      );
    }
    const orderCol = order?.col || 'created_at';
    const asc = order?.col ? order.ascending !== false : false;
    items.sort((a: any, b: any) => {
      const va = a[orderCol] ?? '';
      const vb = b[orderCol] ?? '';
      if (va < vb) return asc ? -1 : 1;
      if (va > vb) return asc ? 1 : -1;
      return 0;
    });

    return NextResponse.json({ data: items, error: null, count: items.length });
  } catch (error: any) {
    console.error('DynamoDB /api/db error:', error);
    return NextResponse.json(
      { data: [], error: { message: error?.message || 'DynamoDB query failed' }, count: 0 },
      { status: 500 }
    );
  }
}
