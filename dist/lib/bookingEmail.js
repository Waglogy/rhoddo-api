// The confirmation email a buyer gets once their booking is confirmed: event details,
// a QR pass for every ticket, and what they told the host in the registration form.
import QRCode from 'qrcode';
import { prisma } from '../db.js';
import { sendMail } from './mailer.js';
import { eventWords } from './eventWords.js';
const SITE_URL = process.env.PUBLIC_WEB_URL || 'https://rhoddo.com';
const TIME_ZONE = 'Asia/Kolkata';
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const inr = (n) => (n <= 0 ? 'Free' : `₹${n.toLocaleString('en-IN')}`);
function whenText(date, endDate) {
    const day = (d) => d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: TIME_ZONE });
    const time = date.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: TIME_ZONE });
    if (endDate && day(endDate) !== day(date))
        return `${day(date)}, ${time} to ${day(endDate)}`;
    return `${day(date)}, ${time}`;
}
function answerText(v, type) {
    if (v === undefined || v === '')
        return '—';
    if (type === 'image')
        return 'Photo uploaded';
    if (type === 'file')
        return 'File uploaded';
    if (typeof v === 'boolean')
        return v ? 'Yes' : 'No';
    if (Array.isArray(v))
        return v.length ? v.join(', ') : '—';
    return String(v);
}
/** Builds the email for a booking. Exported for tests and previews. */
export async function buildBookingEmail(bookingId) {
    const booking = await prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
        include: {
            user: true,
            tier: true,
            tickets: { orderBy: { createdAt: 'asc' } },
            event: { include: { venue: { include: { organizer: true } } } },
        },
    });
    const to = booking.contactEmail || booking.user.email;
    const { event } = booking;
    const host = event.venue.organizer?.businessName ?? event.hostName;
    const form = booking.formAnswers ? JSON.parse(booking.formAnswers) : null;
    const when = whenText(event.date, event.endDate);
    const where = [event.venue.name, event.venue.address, event.district].filter(Boolean).join(', ');
    const eventUrl = `${SITE_URL}/event/${event.id}`;
    const firstName = booking.user.name.trim().split(/\s+/)[0] || 'there';
    const w = eventWords(event.category);
    const ticketWord = booking.qty === 1 ? w.ticket : w.tickets;
    // Sports events: 'Show your pass at the start.' Others: 'Show the QR pass for each ticket at the entry.'
    const showPasses = w.registration
        ? `Show ${booking.qty === 1 ? 'your QR pass' : 'the QR pass for each person'} at the start`
        : 'Show the QR pass for each ticket at the entry';
    // One QR per ticket, attached inline so it shows even when the email client blocks images from the web.
    const attachments = await Promise.all(booking.tickets.map(async (t, i) => ({
        filename: `rhoddo-pass-${i + 1}.png`,
        content: await QRCode.toBuffer(t.code, { width: 360, margin: 2, errorCorrectionLevel: 'M' }),
        contentType: 'image/png',
        cid: `pass-${i}@rhoddo`,
    })));
    // Answers for one person, matched to the pass they belong to.
    const answersFor = (i) => form ? (form.perTicket ? form.answers[i] : i === 0 ? form.answers[0] : undefined) : undefined;
    const subject = `You're in: ${event.title} · ${booking.qty} ${ticketWord}`;
    // ---- Plain text ----
    const lines = [
        `Hi ${firstName},`,
        '',
        `Your ${w.booking} for ${event.title} is confirmed.`,
        '',
        `When: ${when}`,
        `Where: ${where}`,
        `Pass: ${booking.tier.name} × ${booking.qty}`,
        `Order: ${booking.orderNo}`,
        `Paid: ${inr(booking.total)}${booking.discount > 0 ? ` (promo saved ${inr(booking.discount)})` : ''}`,
        `Hosted by: ${host}`,
        '',
        `${showPasses}. ${booking.qty === 1 ? 'It is' : 'They are'} attached to this email and in the Passes tab of the Rhoddo app.`,
        '',
    ];
    booking.tickets.forEach((t, i) => {
        lines.push(`Pass ${i + 1}: ${t.code}`);
        const answers = answersFor(i);
        if (form && answers) {
            for (const f of form.fields)
                lines.push(`  ${f.label}: ${answerText(answers[f.id], f.type)}`);
        }
    });
    lines.push('', `Event page: ${eventUrl}`, '', 'See you there,', 'Rhoddo');
    const text = lines.join('\n');
    // ---- HTML (tables and inline styles, so it looks right in Gmail and Outlook) ----
    const row = (label, value, labelWidth = '') => `<tr><td style="padding:4px 12px 4px 0;color:#6b6b6b;font-size:14px;vertical-align:top;${labelWidth ? `width:${labelWidth}` : 'white-space:nowrap'}">${label}</td>` +
        `<td style="padding:4px 0;color:#1a1a1a;font-size:14px">${value}</td></tr>`;
    const passes = booking.tickets
        .map((t, i) => {
        const answers = answersFor(i);
        const answerRows = form && answers
            ? `<table role="presentation" style="margin-top:12px;border-collapse:collapse;width:100%">${form.fields
                .map((f) => row(escapeHtml(f.label), escapeHtml(answerText(answers[f.id], f.type)), '40%'))
                .join('')}</table>`
            : '';
        return `
      <div style="border:1px solid #e6e1d6;border-radius:12px;padding:16px;margin-top:16px;text-align:center">
        <div style="font-size:12px;letter-spacing:1px;color:#D1364B;text-transform:uppercase">Pass ${i + 1} of ${booking.tickets.length}</div>
        <img src="cid:pass-${i}@rhoddo" width="180" height="180" alt="QR pass ${i + 1}" style="display:block;margin:12px auto" />
        <div style="font-family:monospace;font-size:14px;color:#1a1a1a">${escapeHtml(t.code)}</div>
        <div style="text-align:left">${answerRows}</div>
      </div>`;
    })
        .join('');
    const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f6f1e6">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px;font-family:Arial,Helvetica,sans-serif">
    <div style="font-size:22px;font-weight:bold;color:#D1364B">Rhoddo</div>
    <div style="background:#ffffff;border-radius:16px;padding:24px;margin-top:16px">
      <p style="margin:0;font-size:15px;color:#1a1a1a">Hi ${escapeHtml(firstName)},</p>
      <h1 style="margin:12px 0 4px;font-size:22px;color:#1a1a1a">You're in! ${escapeHtml(event.title)}</h1>
      <p style="margin:0 0 16px;font-size:14px;color:#6b6b6b">Your ${w.booking} is confirmed.</p>
      <table role="presentation" style="border-collapse:collapse">
        ${row('When', escapeHtml(when))}
        ${row('Where', escapeHtml(where))}
        ${row('Pass', `${escapeHtml(booking.tier.name)} × ${booking.qty}`)}
        ${row('Order', escapeHtml(booking.orderNo))}
        ${row('Paid', `${inr(booking.total)}${booking.discount > 0 ? ` <span style="color:#6b6b6b">(promo saved ${inr(booking.discount)})</span>` : ''}`)}
        ${row('Hosted by', escapeHtml(host))}
      </table>
      <p style="margin:20px 0 0;font-size:14px;color:#1a1a1a">
        ${showPasses}. ${booking.qty === 1 ? "It's" : "They're"} also in the <b>Passes</b> tab of the Rhoddo app.
      </p>
      ${form ? `<p style="margin:16px 0 0;font-size:14px;color:#6b6b6b">Your details for <b>${escapeHtml(form.name)}</b> are under each pass.</p>` : ''}
      ${passes}
      <p style="margin:24px 0 0;text-align:center">
        <a href="${eventUrl}" style="display:inline-block;background:#D1364B;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:10px;font-size:14px">View event</a>
      </p>
    </div>
    <p style="font-size:12px;color:#8a8a8a;text-align:center;margin-top:16px">
      You're getting this because you ${w.booked} on Rhoddo. Questions about the event? Contact ${escapeHtml(host)}.
    </p>
  </div>
</body></html>`;
    return { to, subject, text, html, attachments, alreadySent: booking.confirmationEmailSentAt !== null };
}
/**
 * Emails the buyer their confirmation, once. Runs in the background after a booking
 * is confirmed; nothing here can fail or slow down the booking itself.
 */
export async function sendBookingConfirmationEmail(bookingId) {
    try {
        const mail = await buildBookingEmail(bookingId);
        if (!mail.to || mail.alreadySent)
            return;
        // Claim it first, so two confirmations racing each other can't both send.
        const claimed = await prisma.booking.updateMany({
            where: { id: bookingId, confirmationEmailSentAt: null },
            data: { confirmationEmailSentAt: new Date() },
        });
        if (claimed.count === 0)
            return;
        const sent = await sendMail({ to: mail.to, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
        // Not sent (no SMTP yet, or the service failed): clear the mark so it can be sent later.
        if (!sent) {
            await prisma.booking.update({ where: { id: bookingId }, data: { confirmationEmailSentAt: null } });
        }
    }
    catch (err) {
        console.error('[mail] booking confirmation', bookingId, err instanceof Error ? err.message : err);
    }
}
