import {
  ScanCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  scanItems,
  queryItems,
  putItem,
  updateItem,
  deleteItem,
} from '@/lib/aws/dynamo';
import { ddb } from '@/lib/aws/dynamodb';

const PRIVATE_ADMIN_TABLE =
  process.env.DYNAMODB_TABLE_PRIVATE_ADMIN || 'magnevents-private-admin';

const CACHE_TTL_MS = 30_000;
let summaryCache: { data: any[]; expiresAt: number } | null = null;

export function invalidateEmailLogsCache() {
  summaryCache = null;
}

export function extractSenderFromBody(body?: string) {
  if (!body || typeof body !== 'string') {
    return { client_name: '', client_email: '', client_phone: '' };
  }
  const bodyText = body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const nameMatch = bodyText.match(/(?:Artist Name|Client Name|Name)\s*[:\-]?\s*([A-Za-z][A-Za-z\s.'-]{1,50}?)(?=\s+(?:Email|Client Email|E-mail|Phone|WhatsApp|Mobile|Contact|Category|Event|Location|Date|Budget|Message|$))/i);
  const emailMatch = bodyText.match(
    /(?:Email|Client Email|E-mail)\s*[:\-]?\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i
  );
  const phoneMatch = bodyText.match(
    /(?:Phone|WhatsApp|Mobile|Contact)\s*[:\-]?\s*(\+?[0-9][0-9\s\-]{7,15})/i
  );

  return {
    client_name: nameMatch ? nameMatch[1].trim() : '',
    client_email: emailMatch ? emailMatch[1].trim() : '',
    client_phone: phoneMatch ? phoneMatch[1].trim() : '',
  };
}

export function normalizeEmailItem(
  item: Record<string, any>,
  source: 'analytics_events' | 'private_admin',
  includeBody = false
) {
  const pk = item.pk || item.PK || '';
  const sk = item.sk || item.SK || '';
  const id = String(item.id || pk || sk || '');
  const sentAt = item.sent_at || item.created_at || (source === 'analytics_events' ? sk : '') || '';
  const createdAt = item.created_at || item.sent_at || sentAt;
  const extracted = extractSenderFromBody(item.body);

  const normalized: Record<string, any> = {
    id,
    pk,
    sk,
    _source: source,
    booking_id: item.booking_id || null,
    recipient_email: item.recipient_email || '',
    subject: item.subject || '(No Subject)',
    email_type: item.email_type || 'client_inquiry',
    status: item.status || 'sent',
    error_message: item.error_message || null,
    sent_at: sentAt,
    created_at: createdAt,
    client_name: item.client_name || item.bookings?.client_name || extracted.client_name || '',
    client_email: item.client_email || item.bookings?.client_email || extracted.client_email || '',
    client_phone: item.client_phone || item.bookings?.client_phone || extracted.client_phone || '',
  };

  if (includeBody) {
    normalized.body = item.body || '';
  }

  return normalized;
}

async function scanPrivateAdminEmails(): Promise<Record<string, any>[]> {
  const items: Record<string, any>[] = [];
  let lastKey: Record<string, any> | undefined;

  do {
    const res: any = await ddb.send(
      new ScanCommand({
        TableName: PRIVATE_ADMIN_TABLE,
        FilterExpression: 'begins_with(PK, :emailPrefix)',
        ExpressionAttributeValues: { ':emailPrefix': 'EMAIL#' },
        ExclusiveStartKey: lastKey,
      })
    );
    if (res.Items?.length) {
      items.push(...res.Items);
    }
    lastKey = res.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

function dedupeAndSort(items: Record<string, any>[]) {
  const seen = new Set<string>();
  const deduped: Record<string, any>[] = [];

  for (const item of items) {
    const primaryKey = item.id ? `id:${item.id}` : '';
    const fallbackKey = `${item.sent_at}|${item.recipient_email}|${item.subject}`;
    if ((primaryKey && seen.has(primaryKey)) || seen.has(fallbackKey)) {
      continue;
    }
    if (primaryKey) seen.add(primaryKey);
    seen.add(fallbackKey);
    deduped.push(item);
  }

  deduped.sort((a, b) => {
    const ta = new Date(a.sent_at || a.created_at || 0).getTime();
    const tb = new Date(b.sent_at || b.created_at || 0).getTime();
    return tb - ta;
  });

  return deduped;
}

export interface ListEmailLogsOptions {
  includeBody?: boolean;
  filterType?: string;
  startMs?: number;
  endMs?: number;
  fresh?: boolean;
}

export async function listAllEmailLogs(options: ListEmailLogsOptions = {}) {
  const { includeBody = false, filterType, startMs, endMs, fresh = false } = options;

  let records: Record<string, any>[];

  if (!includeBody && !fresh && summaryCache && summaryCache.expiresAt > Date.now()) {
    records = summaryCache.data;
  } else {
    const [aeItems, paItems] = await Promise.all([
      scanItems('analytics_events', {
        FilterExpression: 'begins_with(pk, :emailPrefix) OR #t = :emailType',
        ExpressionAttributeNames: { '#t': 'type' },
        ExpressionAttributeValues: { ':emailPrefix': 'email#', ':emailType': 'email' },
      }),
      scanPrivateAdminEmails().catch((err) => {
        console.error('[emailLogs] Failed to scan private-admin EMAIL# records:', err?.message || err);
        return [];
      }),
    ]);

    const normalized = [
      ...aeItems
        .filter((item: any) => String(item.pk || '').startsWith('email#') || item.type === 'email')
        .map((item: any) => normalizeEmailItem(item, 'analytics_events', includeBody)),
      ...paItems.map((item: any) => normalizeEmailItem(item, 'private_admin', includeBody)),
    ];

    records = dedupeAndSort(normalized);

    if (!includeBody) {
      summaryCache = { data: records, expiresAt: Date.now() + CACHE_TTL_MS };
    }
  }

  return records.filter((r) => {
    if (filterType && filterType !== 'all' && r.email_type !== filterType) {
      return false;
    }
    if (typeof startMs === 'number' || typeof endMs === 'number') {
      const t = new Date(r.sent_at || r.created_at || 0).getTime();
      if (typeof startMs === 'number' && t < startMs) return false;
      if (typeof endMs === 'number' && t > endMs) return false;
    }
    return true;
  });
}

export async function findEmailById(id: string) {
  if (!id) return null;

  // 1. Direct lookup in analytics_events when id is an email# pk
  if (id.startsWith('email#')) {
    const matches = await queryItems('analytics_events', {
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': id },
    });
    if (matches.length > 0) {
      return normalizeEmailItem(matches[0], 'analytics_events', true);
    }
  }

  // 2. Direct lookup in private-admin (handles both EMAIL#<uuid> and raw <uuid>)
  const paPk = id.startsWith('EMAIL#') ? id : `EMAIL#${id}`;
  try {
    const res = await ddb.send(
      new GetCommand({
        TableName: PRIVATE_ADMIN_TABLE,
        Key: { PK: paPk, SK: 'META' },
      })
    );
    if (res.Item) {
      return normalizeEmailItem(res.Item, 'private_admin', true);
    }
  } catch (err: any) {
    console.error('[emailLogs] private-admin GetCommand error:', err?.message || err);
  }

  // 3. Fallback scan on analytics_events by id attribute
  const fallback = await scanItems('analytics_events', {
    FilterExpression: 'id = :id',
    ExpressionAttributeValues: { ':id': id },
  });
  if (fallback.length > 0) {
    return normalizeEmailItem(fallback[0], 'analytics_events', true);
  }

  return null;
}

export async function updateEmailById(id: string, updates: Record<string, any>) {
  const existing = await findEmailById(id);
  if (!existing) return null;

  invalidateEmailLogsCache();

  if (existing._source === 'private_admin') {
    const entries = Object.entries(updates).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return existing;

    const exprNames: Record<string, string> = {};
    const exprValues: Record<string, any> = {};
    const setParts: string[] = [];

    entries.forEach(([k, v], i) => {
      exprNames[`#f${i}`] = k;
      exprValues[`:v${i}`] = v;
      setParts.push(`#f${i} = :v${i}`);
    });

    const res = await ddb.send(
      new UpdateCommand({
        TableName: PRIVATE_ADMIN_TABLE,
        Key: { PK: existing.pk, SK: existing.sk || 'META' },
        UpdateExpression: `SET ${setParts.join(', ')}`,
        ExpressionAttributeNames: exprNames,
        ExpressionAttributeValues: exprValues,
        ReturnValues: 'ALL_NEW',
      })
    );
    return res.Attributes ? normalizeEmailItem(res.Attributes, 'private_admin', true) : null;
  }

  const updated = await updateItem('analytics_events', { pk: existing.pk, sk: existing.sk }, updates);
  return updated ? normalizeEmailItem(updated, 'analytics_events', true) : null;
}

export async function deleteEmailById(id?: string, key?: Record<string, any>) {
  invalidateEmailLogsCache();

  if (key?.PK && key?.SK) {
    await ddb.send(
      new DeleteCommand({
        TableName: PRIVATE_ADMIN_TABLE,
        Key: { PK: key.PK, SK: key.SK },
      })
    );
    return true;
  }

  if (key?.pk && key?.sk) {
    await deleteItem('analytics_events', { pk: key.pk, sk: key.sk });
    return true;
  }

  if (!id) return false;
  const existing = await findEmailById(id);
  if (!existing) return false;

  if (existing._source === 'private_admin') {
    await ddb.send(
      new DeleteCommand({
        TableName: PRIVATE_ADMIN_TABLE,
        Key: { PK: existing.pk, SK: existing.sk || 'META' },
      })
    );
    return true;
  }

  await deleteItem('analytics_events', { pk: existing.pk, sk: existing.sk });
  return true;
}

export interface EmailLogInput {
  booking_id?: string | null;
  recipient_email: string;
  subject: string;
  body: string;
  email_type?: string;
  status?: string;
  error_message?: string | null;
  sent_at?: string;
}

export async function logEmailToDynamo(input: EmailLogInput) {
  const sentAt = input.sent_at || new Date().toISOString();
  const pk = `email#${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const item = {
    pk,
    sk: sentAt,
    id: pk,
    type: 'email',
    booking_id: input.booking_id ?? null,
    recipient_email: input.recipient_email,
    subject: input.subject,
    body: input.body,
    email_type: input.email_type || 'custom',
    status: input.status || 'sent',
    error_message: input.error_message ?? null,
    sent_at: sentAt,
    created_at: sentAt,
  };
  await putItem('analytics_events', item);
  invalidateEmailLogsCache();
  return normalizeEmailItem(item, 'analytics_events', true);
}
