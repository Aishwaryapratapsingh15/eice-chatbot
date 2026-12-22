import nodemailer from 'nodemailer';
import { config } from './config.js';

export interface BookingMail {
  id: number;
  name: string;
  email: string;
  company: string;
  scope: string;
  slot: string;
}

const transporter = config.smtpHost
  ? nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPass } : undefined,
    })
  : null;

/** Removes line breaks so a visitor cannot inject extra mail headers through their name. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

/** Emails the sales team about a new demo request. Returns false (and logs) instead of throwing. */
export async function notifySalesOfBooking(booking: BookingMail): Promise<boolean> {
  if (!transporter) {
    console.warn('SMTP is not configured; booking #' + booking.id + ' was saved but no email was sent.');
    return false;
  }
  try {
    await transporter.sendMail({
      from: config.mailFrom || config.smtpUser,
      to: config.salesNotifyEmail,
      replyTo: booking.email,
      subject: 'Demo request from the website chatbot: ' + oneLine(booking.name) + (booking.company ? ' | ' + oneLine(booking.company) : ''),
      text: [
        'A visitor asked for a demo through the EICE AI Assistant.',
        '',
        'Reference: #' + booking.id,
        'Name: ' + oneLine(booking.name),
        'Email: ' + oneLine(booking.email),
        'Company: ' + (oneLine(booking.company) || '-'),
        'Preferred time: ' + (oneLine(booking.slot) || '-'),
        'What they want: ' + (booking.scope.trim() || '-'),
      ].join('\n'),
    });
    return true;
  } catch (err) {
    console.error('Booking email failed:', err instanceof Error ? err.message : err);
    return false;
  }
}
