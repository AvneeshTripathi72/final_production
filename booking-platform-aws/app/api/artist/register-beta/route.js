import { NextResponse } from 'next/server';
import nodemailer from 'nodemailer';
import { putItem } from '@/lib/aws/dynamo';

export const dynamic = 'force-dynamic';

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function POST(req) {
  try {
    const body = await req.json();
    const {
      stageName,
      phone,
      email,
      location,
      category,
      startingPrice,
      languages,
      portfolioUrl,
      notes,
    } = body || {};

    if (!stageName || !phone || !email || !location) {
      return NextResponse.json(
        { error: 'Name, Phone Number, Email, and Location are required.' },
        { status: 400 }
      );
    }

    const id = `art_beta_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const priceNum = Number(String(startingPrice || '0').replace(/[^0-9]/g, '')) || 0;
    const nowIso = new Date().toISOString();

    const item = {
      id,
      name: String(stageName).trim(),
      stage_name: String(stageName).trim(),
      public_alias: String(stageName).trim(),
      phone: String(phone).trim(),
      phone_no: String(phone).trim(),
      email: String(email).trim().toLowerCase(),
      city: String(location).trim(),
      category: String(category || 'Singer').trim(),
      price_min: priceNum,
      proposed_price: priceNum,
      performing_language: String(languages || '').trim(),
      portfolio_url: String(portfolioUrl || '').trim(),
      notes: String(notes || '').trim(),
      verification_status: 'pending',
      status: 'pending',
      is_live: false,
      completion_percentage: 100,
      source: 'main_site_onboarding',
      created_at: nowIso,
    };

    await putItem('artists', item);

    // Send admin notification email & log to DynamoDB (best-effort, non-blocking for registration success)
    const smtpUser = (process.env.EMAIL_USER || process.env.SMTP_USER || '').replace(/['"]/g, '').trim();
    const smtpPass = (process.env.EMAIL_PASS || process.env.SMTP_PASS || '').replace(/['"]/g, '').trim();
    const adminRecipient = (
      process.env.ADMIN_ALERT_EMAIL ||
      smtpUser ||
      'artists@magnevents.in'
    ).trim();

    if (smtpUser && smtpPass && adminRecipient) {
      const subject = `🎤 [Artist Registration] ${item.stage_name} (${item.category}) - ${item.city}`;
      const priceLabel = priceNum > 0 ? `₹${priceNum.toLocaleString('en-IN')}` : (startingPrice || 'Not specified');
      const portfolioHtml = item.portfolio_url
        ? `<a href="${escapeHtml(item.portfolio_url)}" target="_blank" rel="noopener noreferrer" style="color:#0284c7;text-decoration:none;word-break:break-all;">${escapeHtml(item.portfolio_url)}</a>`
        : 'Not provided';

      const htmlBody = `
        <!DOCTYPE html>
        <html>
        <body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;">
          <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e4e4e7;box-shadow:0 8px 24px rgba(15,23,42,0.08);">
            <div style="background:linear-gradient(135deg,#3b1222 0%,#0f172a 100%);color:#ffffff;padding:24px;">
              <span style="display:inline-block;padding:4px 12px;border-radius:999px;font-size:11px;font-weight:700;background:#fde68a;color:#78350f;">NEW ARTIST REGISTRATION</span>
              <h1 style="margin:12px 0 0;font-size:22px;font-weight:800;">${escapeHtml(item.stage_name)}</h1>
              <p style="margin:6px 0 0;font-size:13px;color:#cbd5e1;">${escapeHtml(item.category)} &bull; ${escapeHtml(item.city)} &bull; ID: ${escapeHtml(id)}</p>
            </div>
            <div style="padding:24px;">
              <table width="100%" cellpadding="10" cellspacing="0" style="border-collapse:collapse;font-size:13px;border:1px solid #e2e8f0;margin-bottom:20px;">
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="width:170px;color:#64748b;font-weight:600;">Artist / Stage Name</td><td style="font-weight:700;color:#0f172a;">${escapeHtml(item.stage_name)}</td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Phone / WhatsApp</td><td>${escapeHtml(item.phone)}</td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Email</td><td><a href="mailto:${escapeHtml(item.email)}" style="color:#0284c7;text-decoration:none;">${escapeHtml(item.email)}</a></td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Location (City)</td><td>${escapeHtml(item.city)}</td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Artist Type</td><td>${escapeHtml(item.category)}</td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Price Range</td><td style="color:#059669;font-weight:700;">${escapeHtml(priceLabel)}</td></tr>
                <tr style="border-bottom:1px solid #f1f5f9;"><td style="color:#64748b;font-weight:600;">Languages</td><td>${escapeHtml(item.performing_language || 'Not specified')}</td></tr>
                <tr><td style="color:#64748b;font-weight:600;">Portfolio / Links</td><td>${portfolioHtml}</td></tr>
              </table>
              ${item.notes ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px;margin-bottom:20px;"><div style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;margin-bottom:6px;">Bio / Experience / Notes</div><div style="font-size:13px;color:#334155;white-space:pre-wrap;line-height:1.5;">${escapeHtml(item.notes)}</div></div>` : ''}
              <div style="text-align:center;">
                <a href="https://admin.magnevents.in/dashboard/artist-requests" target="_blank" rel="noopener noreferrer" style="display:inline-block;background:#0f172a;color:#ffffff;padding:12px 24px;border-radius:10px;text-decoration:none;font-size:13px;font-weight:700;">Review in Admin Portal &rarr;</a>
              </div>
            </div>
          </div>
        </body>
        </html>
      `;

      const plainText = [
        `New Artist Registration - ${item.stage_name}`,
        `Phone: ${item.phone}`,
        `Email: ${item.email}`,
        `Location: ${item.city}`,
        `Category: ${item.category}`,
        `Price Range: ${priceLabel}`,
        `Languages: ${item.performing_language || 'Not specified'}`,
        `Portfolio: ${item.portfolio_url || 'Not provided'}`,
        `Notes: ${item.notes || 'None'}`,
        `ID: ${id}`,
      ].join('\n');

      let emailStatus = 'sent';
      let errorMessage = null;
      try {
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: { user: smtpUser, pass: smtpPass },
        });
        await transporter.sendMail({
          from: `"Magnevents Artists" <${process.env.EMAIL_FROM || smtpUser}>`,
          to: adminRecipient,
          replyTo: item.email,
          subject,
          text: plainText,
          html: htmlBody,
        });
      } catch (mailErr) {
        emailStatus = 'failed';
        errorMessage = mailErr?.message || 'SMTP send failed';
        console.error('[register-beta] Failed to send admin notification email:', errorMessage);
      }

      try {
        const pk = `email#${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        await putItem('analytics_events', {
          pk,
          sk: nowIso,
          id: pk,
          type: 'email',
          booking_id: id,
          recipient_email: adminRecipient,
          subject,
          body: htmlBody,
          email_type: 'artist_registration_inquiry',
          status: emailStatus,
          error_message: errorMessage,
          sent_at: nowIso,
          created_at: nowIso,
        });
      } catch (logErr) {
        console.error('[register-beta] Failed to log email to DynamoDB:', logErr?.message || logErr);
      }
    }

    return NextResponse.json({ success: true, id, item });
  } catch (err) {
    return NextResponse.json({ error: err?.message || 'Failed to save registration' }, { status: 500 });
  }
}
