import { NextResponse } from 'next/server';
import nodemailer from 'nodemailer';
import { findEmailById, updateEmailById } from '@/lib/aws/emailLogs';

export async function POST(req: Request) {
  try {
    const { emailId, emailIds } = await req.json();
    const idsToProcess: string[] = emailIds || (emailId ? [emailId] : []);

    if (idsToProcess.length === 0) {
      return NextResponse.json({ error: 'No email ID provided' }, { status: 400 });
    }

    const smtpUser = process.env.EMAIL_USER || '';
    const emailPass = process.env.EMAIL_PASS || '';

    if (!smtpUser || !emailPass) {
      return NextResponse.json({ error: 'Email credentials not configured in environment variables' }, { status: 500 });
    }

    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: smtpUser,
        pass: emailPass,
      },
    });

    const results = [];

    for (const id of idsToProcess) {
      const emailRecord = await findEmailById(id);

      if (!emailRecord) {
        results.push({ id, status: 'error', error: 'Email record not found' });
        continue;
      }

      try {
        const isHtml = emailRecord.body && emailRecord.body.includes('<');
        const targetRecipient =
          emailRecord.recipient_email && !['bookings@magnevents.in', 'artists@magnevents.in', 'founder@magnevents.in'].includes(emailRecord.recipient_email)
            ? emailRecord.recipient_email
            : smtpUser;
        await transporter.sendMail({
          from: `"Magnevents Bookings" <${process.env.EMAIL_FROM || smtpUser}>`,
          to: targetRecipient,
          replyTo: 'bookings@magnevents.in',
          subject: emailRecord.subject,
          ...(isHtml ? { html: emailRecord.body } : { text: emailRecord.body }),
        });

        await updateEmailById(id, {
          status: 'sent',
          error_message: null,
          sent_at: new Date().toISOString(),
        });

        results.push({ id, status: 'sent' });
      } catch (sendErr: any) {
        await updateEmailById(id, {
          status: 'failed',
          error_message: sendErr.message,
        });

        results.push({ id, status: 'failed', error: sendErr.message });
      }
    }

    const hasFailures = results.some(r => r.status === 'failed' || r.status === 'error');
    return NextResponse.json({
      success: !hasFailures,
      results,
    });
  } catch (error: any) {
    console.error('[ResendEmailAPI] Error:', error);
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 });
  }
}
