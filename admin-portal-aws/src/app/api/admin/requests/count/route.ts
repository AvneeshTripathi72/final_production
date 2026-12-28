import { NextResponse } from 'next/server';
import { scanItems } from '@/lib/aws/dynamo';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const bookings = await scanItems('bookings', {});
    const pending = bookings.filter((b: any) => !b.status || b.status === 'pending').length;
    return NextResponse.json({ success: true, data: { count: pending, total: bookings.length } });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error?.message || 'Failed to count requests' }, { status: 500 });
  }
}
