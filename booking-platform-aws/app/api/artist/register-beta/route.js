import { NextResponse } from 'next/server';
import { putItem } from '@/lib/aws/dynamo';
import nodemailer from 'nodemailer';

export const dynamic = 'force-dynamic';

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
      created_at: new Date().toISOString(),
    };

    await putItem('artists', item);

    // Send email notification & log in Email Logs (analytics_events)
    const smtpUser = process.env.EMAIL_USER || '';
    const emailPass = process.env.EMAIL_PASS || '';
    const adminRecipient = process.env.ADMIN_ALERT_EMAIL || smtpUser || 'magneventsdotin@gmail.com';
    const emailSubject = `[ARTIST REGISTRATION] ${item.name} (${item.category}) - ${item.city}`;
    const emailBody = `New Artist Registration\nName: ${item.name}\nPhone: ${item.phone}\nEmail: ${item.email}\nCity: ${item.city}\nCategory: ${item.category}\nPrice: ${item.price_range || item.price_min}\nLanguages: ${item.languages}\nPortfolio: ${item.portfolio_link || 'N/A'}\nNotes: ${item.notes || 'N/A'}`;
    let emailStatus = 'sent';
    let emailErrMsg = null;

    if (smtpUser && emailPass) {
      try {
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: { user: smtpUser, pass: emailPass },
        });
        await transporter.sendMail({
          from: `"Magnevents Artist Onboarding" <${process.env.EMAIL_FROM || smtpUser}>`,
          to: adminRecipient,
          replyTo: item.email,
          subject: emailSubject,
          text: emailBody,
        });
      } catch (mailErr) {
        emailStatus = 'failed';
        emailErrMsg = mailErr?.message || 'SMTP error';
      }
    }

    try {
      await putItem('analytics_events', {
        pk: 'email#' + Date.now(),
        sk: new Date().toISOString(),
        recipient_email: adminRecipient,
        client_name: item.name,
        client_email: item.email,
        client_phone: item.phone,
        subject: emailSubject,
        body: emailBody,
        email_type: 'artist_registration_inquiry',
        status: emailStatus,
        error_message: emailErrMsg,
        sent_at: new Date().toISOString(),
      });
    } catch {}

    return NextResponse.json({ success: true, id, item });
  } catch (err) {
    return NextResponse.json({ error: err?.message || 'Failed to save registration' }, { status: 500 });
  }
}
