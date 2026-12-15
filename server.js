require('dotenv').config();
const express = require('express');
const sgMail = require('@sendgrid/mail');
const { createMeetEvent, getAvailability, upcomingWeekdays, upcomingCalls, markEvent, callLabel } = require('./calendar');
const { sendGmail } = require('./gmail');
const { confirmationEmail, reminderEmail } = require('./emails');
const { saveInquiry } = require('./supabase');

const app = express();
app.use(express.json());

// The site moved from roofengine.isngs.com. A permanent redirect sends old links and Google's
// listing to the same page on the new address. Only works while the old domain points at this service.
const SITE_URL = 'https://isn-roofengine.isngs.com';
const OLD_HOSTS = ['roofengine.isngs.com'];
app.use((req, res, next) => (OLD_HOSTS.includes(req.hostname) ? res.redirect(301, SITE_URL + req.originalUrl) : next()));

app.use(express.static(__dirname));

sgMail.setApiKey(process.env.SENDGRID_API_KEY || '');

const ADMIN_EMAILS = ['paid@isngs.com', 'kaustubh.b1@isngs.com'];
const TEAM_CC = ['dinesh@isngs.com', 'shreyas.a@isngs.com', 'kaustubh.b1@isngs.com'];
// SendGrid rejects an address that is in both To and Cc.
const ccFor = (to) => TEAM_CC.filter((a) => a !== String(to).trim().toLowerCase());
const FROM_EMAIL = process.env.SENDGRID_FROM_EMAIL;

// Gmail keeps a copy in info@isngs.com's Sent folder; SendGrid is the fallback until GMAIL_REFRESH_TOKEN is set.
const sendMail = process.env.GMAIL_REFRESH_TOKEN ? sendGmail : (msg) => sgMail.send(msg);

const SERVICE_LABELS = {
  google_ads: 'Google Ads (PPC)',
  meta_ads: 'Meta Ads',
  seo: 'Search Engine Marketing (SEO)',
  smm: 'Social Media Marketing (SMM)',
  website_dev: 'Website Development',
  other: 'Other',
};

// Country code from the dropdown + the number as typed → one international number, e.g. +447700900123.
// ponytail: light rules, not full per-country validation; use libphonenumber-js if bad numbers get through.
function toInternational(countryCode, number) {
  if (!/^\+\d{1,4}$/.test(countryCode)) return null;
  let digits = String(number || '').replace(/\D/g, '');
  if (countryCode === '+1') {
    digits = digits.replace(/^1(?=\d{10}$)/, ''); // typed the 1 again
    if (digits.length !== 10) return null;
  } else if (countryCode !== '+39') {
    digits = digits.replace(/^0/, ''); // local leading 0 (UK 07700… → +44 7700…); Italy keeps its 0
  }
  return digits.length >= 4 && countryCode.length - 1 + digits.length <= 15 ? countryCode + digits : null;
}

app.get('/api/availability', async (req, res) => {
  try {
    res.json(await getAvailability());
  } catch (err) {
    console.error('Availability error:', err.response ? err.response.data : err.message);
    res.status(502).json({ error: 'Could not load available times.' });
  }
});

app.post('/api/contact', async (req, res) => {
  // countryCode defaults to +1 for pages loaded before the dropdown existed (they only took US numbers).
  const { name, company, email, phone: phoneInput, countryCode = '+1', service, message, booking } = req.body || {};
  if (!name || !company || !email || !phoneInput || !service) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  const phone = toInternational(countryCode, phoneInput);
  if (!phone) {
    return res.status(400).json({ error: 'Please enter a valid phone number for the selected country.' });
  }
  // Ticked box on the form. Only these leads may get the AI voice call.
  const callConsent = req.body.callConsent === 'yes';

  const serviceLabel = SERVICE_LABELS[service] || service;

  let meetLink = null;
  let scheduledLabel = null;
  if (booking && booking.date && booking.time) {
    if (!upcomingWeekdays().includes(booking.date)) {
      return res.status(400).json({ error: 'Please choose an available weekday and time.' });
    }
    booking.timeZone = 'America/New_York';
    try {
      // Checked again here so a slot taken since the visitor opened the picker can't be double-booked.
      if (!(await getAvailability([booking.date]))[booking.date].includes(booking.time)) {
        return res.status(409).json({ error: 'That time is no longer available. Please pick another.' });
      }
      // Local times plus timeZone, so Google places the call in Eastern Time whatever the server's zone.
      const [h, m] = booking.time.split(':').map(Number);
      const endMin = h * 60 + m + 30;
      const endTime = `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
      meetLink = await createMeetEvent({
        summary: `Roof Engine call — ${name} (${company})`,
        description: `Service: ${serviceLabel}\nPhone: ${phone}\nMessage: ${message || '—'}`,
        startISO: `${booking.date}T${booking.time}:00`,
        endISO: `${booking.date}T${endTime}:00`,
        timeZone: booking.timeZone,
        guestEmail: email,
        guest: { firstName: String(name).trim().split(/\s+/)[0], company: String(company) },
      });
      scheduledLabel = `${booking.date} at ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'} ET`;
    } catch (err) {
      console.error('Calendar error:', err.response ? err.response.data : err.message);
      return res.status(502).json({ error: 'Could not book the call. Please try again or choose email only.' });
    }
  }

  // Hand the lead to Rebecca, who calls within ~30 s when the call box is ticked.
  // Placed after the booking checks so a failed booking (which the visitor retries) can't trigger two calls.
  // Not awaited: the visitor shouldn't wait on it, and a failure here only gets logged.
  const rebeccaUrl = process.env.REBECCA_FORM_URL;
  if (rebeccaUrl) {
    fetch(rebeccaUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name, email, phone, company, service, message,
        callConsent: callConsent ? 'yes' : 'no',
      }),
    })
      .then((r) => { if (!r.ok) console.warn('Rebecca intake failed: HTTP', r.status); })
      .catch((err) => console.warn('Rebecca intake failed:', err.message));
  }

  await saveInquiry({ name, company, email, phone, service, message, meetLink, booking, callConsent });

  const adminEmail = {
    to: ADMIN_EMAILS,
    from: FROM_EMAIL,
    replyTo: email,
    subject: `New Roof Engine inquiry — ${name} (${company})`,
    text: [
      `Name: ${name}`,
      `Company: ${company}`,
      `Email: ${email}`,
      `Phone: ${phone}`,
      `Service: ${serviceLabel}`,
      `Message: ${message || '—'}`,
      `AI call consent: ${callConsent ? 'Yes' : 'No'}`,
      scheduledLabel ? `Call scheduled: ${scheduledLabel}` : null,
      meetLink ? `Meet link: ${meetLink}` : null,
    ].filter(Boolean).join('\n'),
  };

  const userEmail = {
    to: email,
    cc: ccFor(email),
    from: FROM_EMAIL,
    ...confirmationEmail({
      firstName: String(name).trim().split(/\s+/)[0], company, serviceLabel, meetLink, scheduledLabel,
    }),
  };

  // By now the inquiry is saved and any call is booked (Google sends the invite itself), so an email
  // failure is only logged: an error here made visitors retry and book the same call twice.
  try {
    await Promise.all([sendMail(adminEmail), sendMail(userEmail)]);
  } catch (err) {
    console.error('Email error:', err.response ? err.response.body || err.response.data : err.message);
  }
  res.json({ ok: true, meetLink });
});

// Reminders: 24 hours and 1 hour before each booked call, checked every 5 minutes.
// A reminder is skipped when the call was booked inside its window (the confirmation just went out),
// and if the server missed the day-before one, only the closer reminder is sent.
const HOUR = 3600000;
const REMINDERS = [{ flag: 'remindedDay', when: 'day', before: 24 * HOUR }, { flag: 'remindedHour', when: 'hour', before: HOUR }];

async function sendDueReminders() {
  const now = Date.now();
  for (const event of await upcomingCalls(24)) {
    try {
      const props = event.extendedProperties.private;
      const start = new Date(event.start.dateTime).getTime();
      const declined = (event.attendees || []).some((a) => a.email === props.email && a.responseStatus === 'declined');
      const due = REMINDERS.filter((r) => !props[r.flag] && start > now && start - now <= r.before
        && new Date(event.created).getTime() < start - r.before);
      if (!due.length || declined || !event.hangoutLink) continue;
      await sendMail({
        to: props.email,
        cc: ccFor(props.email),
        from: FROM_EMAIL,
        ...reminderEmail({
          when: due[due.length - 1].when, firstName: props.firstName, company: props.company,
          meetLink: event.hangoutLink, scheduledLabel: callLabel(event.start.dateTime),
        }),
      });
      await markEvent(event, Object.fromEntries(due.map((r) => [r.flag, 'sent'])));
    } catch (err) {
      console.error('Reminder error:', event.id, err.response ? err.response.body || err.response.data : err.message);
    }
  }
}

const checkReminders = () => sendDueReminders().catch((err) => console.error('Reminder check failed:', err.message));
checkReminders();
setInterval(checkReminders, 5 * 60000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
