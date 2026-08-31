/**
 * Kontaktformular-Proxy (Vercel Serverless Function, Node).
 *
 * Warum: Vorher zeigte das Formular direkt auf formsubmit.co/<Adresse>. Damit standen
 * Endpoint und Zieladresse im Quelltext, jeder Bot konnte ohne die Seite zu oeffnen
 * dorthin posten, und jede Pruefung im Browser war wirkungslos. Hier laufen die
 * Pruefungen serverseitig, erst danach geht die Anfrage raus.
 *
 * Versand: SMTP ueber das eigene Postfach bei IONOS. FormSubmit fiel raus, weil
 * Cloudflare jeden Aufruf aus dem Vercel-Rechenzentrum mit einer Bot-Challenge
 * (403 "Just a moment...") beantwortet, unabhaengig von Referer und User-Agent.
 * Ueber das eigene Postfach gibt es ausserdem keinen Drittanbieter im Weg und
 * SPF/DKIM passen, weil Absender und Mailserver zur Domain gehoeren.
 *
 * Umgebungsvariablen (in Vercel unter Settings > Environment Variables):
 *   SMTP_USER        Postfach, z. B. info@finanztime.com   (Pflicht)
 *   SMTP_PASS        Passwort dieses Postfachs             (Pflicht)
 *   SMTP_HOST        Vorgabe smtp.ionos.de
 *   SMTP_PORT        Vorgabe 465 (SSL). 587 schaltet auf STARTTLS um.
 *   CONTACT_TO       Zieladresse, Vorgabe info@finanztime.com
 *   CONTACT_FROM     Absender, Vorgabe SMTP_USER. Muss dem Postfach gehoeren,
 *                    sonst weist IONOS die Mail ab.
 *   CONTACT_DRYRUN   '1' = alles pruefen, aber nichts versenden (lokale Tests)
 */

import nodemailer from 'nodemailer';

const TO        = process.env.CONTACT_TO || 'info@finanztime.com';
const DRYRUN    = process.env.CONTACT_DRYRUN === '1';
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.ionos.de';
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const FROM      = process.env.CONTACT_FROM || SMTP_USER;

/* Ein Transport pro Instanz, nicht pro Anfrage: so bleibt die Verbindung
   zwischen zwei Aufrufen derselben Instanz bestehen. */
let transport = null;
function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,        // 465 = SSL, 587 = STARTTLS
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      pool: true,
      maxConnections: 1,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return transport;
}

const TOPICS   = ['Baufinanzierung', 'Privatkredit', 'Umschuldung', 'Sonstiges'];
const MAX_MSG  = 5000;
const MIN_FILL = 3000;            // schneller als 3 s ausgefuellt = kein Mensch
const MAX_AGE  = 6 * 60 * 60e3;   // Formular laenger als 6 h offen = veraltetes ts

/* ---------- Rate-Limit pro IP ----------
   Best effort: der Speicher lebt nur so lange wie die Instanz. Als zusaetzliche
   Huerde gegen Serien aus einer Quelle reicht das, als alleinige Abwehr nicht. */
const HITS = new Map();
const WINDOW = 60 * 60e3;
const MAX_PER_WINDOW = 5;
const MIN_GAP = 60e3;

function rateLimited(ip, now) {
  const seen = (HITS.get(ip) || []).filter(t => now - t < WINDOW);
  const blocked = seen.length >= MAX_PER_WINDOW || (seen.length > 0 && now - seen[seen.length - 1] < MIN_GAP);
  if (!blocked) seen.push(now);
  HITS.set(ip, seen);
  if (HITS.size > 500) {
    for (const [key, list] of HITS) if (!list.length || now - list[list.length - 1] > WINDOW) HITS.delete(key);
  }
  return blocked;
}

/* ---------- Body lesen und parsen ---------- */
async function readBody(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object') return req.body;
  let raw = typeof req.body === 'string' ? req.body : '';
  if (!raw) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString('utf8');
  }
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim();

/* ---------- Spam-Heuristik ----------
   Ergibt einen Punktwert. Ab 2 Punkten gilt die Anfrage als verdaechtig: Sie wird
   trotzdem zugestellt, aber im Betreff markiert, damit der Kunde sie filtern kann
   und keine echte Anfrage verloren geht. */
const SPAM_WORDS = /\b(backlink|guest post|link ?building|seo services|search engine optimi[sz]ation|casino|viagra|cialis|payday loan|crypto ?(currency|invest)|bitcoin invest|forex|binary option|dating|escort|nft|airdrop)\b/i;

function spamScore(fields) {
  const msg = fields.message;
  let score = 0;
  const urls = (msg.match(/\b(?:https?:\/\/|www\.)\S+/gi) || []).length;
  if (urls > 2) score += 2; else if (urls > 0) score += 1;
  if (/\[url=|<a\s+href|\[link=/i.test(msg)) score += 2;
  if (SPAM_WORDS.test(msg) || SPAM_WORDS.test(fields.name)) score += 1;
  if (/[Ѐ-ӿ一-鿿]{10,}/.test(msg)) score += 2;   // kyrillische / CJK-Massenmails
  if (/\b(?:https?:\/\/|www\.)/i.test(fields.name)) score += 2;    // URL im Namensfeld
  return score;
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  const body = await readBody(req);
  const wantsJson = String(req.headers.accept || '').includes('application/json');
  const done = () => {
    if (wantsJson) return send(res, 200, { ok: true });
    res.statusCode = 303;
    res.setHeader('Location', '/?gesendet=1#kontakt');
    return res.end();
  };

  // 1. Honeypots: unsichtbare Felder, die nur Bots ausfuellen. Still verwerfen,
  //    damit der Bot einen Erfolg sieht und nicht nachlegt.
  if (str(body._honey) || str(body.website)) return done();

  // 2. Zeitfalle
  const ts = Number(body.ts);
  const now = Date.now();
  if (Number.isFinite(ts) && ts > 0 && (now - ts < MIN_FILL || now - ts > MAX_AGE)) return done();

  // 3. Pflichtfelder und Einwilligung
  const fields = {
    name:    str(body.Name || body.name),
    email:   str(body['E-Mail'] || body.email),
    phone:   str(body.Telefon || body.phone),
    topic:   str(body.Anliegen || body.topic),
    message: str(body.Nachricht || body.message),
    consent: str(body.Datenschutz || body.consent),
  };
  const invalid =
    fields.name.length < 2 ||
    !/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(fields.email) ||
    !TOPICS.includes(fields.topic) ||
    !fields.consent ||
    fields.message.length > MAX_MSG;
  if (invalid) return send(res, 400, { ok: false, error: 'validation' });

  // 4. Rate-Limit
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.socket?.remoteAddress || 'unbekannt';
  if (rateLimited(ip, now)) return send(res, 429, { ok: false, error: 'rate_limited' });

  // 5. Heuristik: zustellen, aber markieren
  const suspicious = spamScore(fields) >= 2;

  /* ---------- Mail bauen ---------- */
  const rows = [
    ['Name',       fields.name],
    ['E-Mail',     fields.email],
    ['Telefon',    fields.phone || '(nicht angegeben)'],
    ['Anliegen',   fields.topic],
    ['Nachricht',  fields.message || '(keine Nachricht)'],
    ['Einwilligung Datenschutz', fields.consent],
  ];

  const esc = v => String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const subject = (suspicious ? '[Spamverdacht] ' : '')
    + `Neue Anfrage über finanztime.com: ${fields.topic}`;

  const text = rows.map(([k, v]) => `${k}:\n${v}`).join('\n\n')
    + (suspicious ? '\n\nHinweis: Die automatische Spam-Prüfung hat diese Anfrage als auffällig eingestuft.' : '');

  const html = `<!DOCTYPE html><html lang="de"><body style="margin:0;padding:24px;background:#F2F4FE;font-family:Helvetica,Arial,sans-serif;color:#080C20;line-height:1.6">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px">
    <p style="margin:0 0 20px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#5A6BA8">Neue Anfrage über finanztime.com</p>
    ${suspicious ? '<p style="margin:0 0 20px;padding:12px 14px;border-radius:8px;background:#FDECEC;color:#8A1F26;font-size:14px">Die automatische Spam-Prüfung hat diese Anfrage als auffällig eingestuft. Bitte vor einer Antwort kurz prüfen.</p>' : ''}
    <table style="width:100%;border-collapse:collapse;font-size:15px">
      ${rows.map(([k, v]) => `<tr>
        <td style="padding:10px 0;border-bottom:1px solid #E4E8F7;color:#5A6BA8;vertical-align:top;width:38%">${esc(k)}</td>
        <td style="padding:10px 0;border-bottom:1px solid #E4E8F7;white-space:pre-wrap">${esc(v)}</td>
      </tr>`).join('')}
    </table>
    <p style="margin:20px 0 0;font-size:13px;color:#5A6BA8">Antworten Sie einfach auf diese Mail, sie geht direkt an ${esc(fields.email)}.</p>
  </div>
</body></html>`;

  if (DRYRUN) return done();

  if (!SMTP_USER || !SMTP_PASS) {
    console.error('[kontakt] SMTP_USER oder SMTP_PASS fehlt, es wurde nichts versendet.');
    return send(res, 502, { ok: false, error: 'upstream' });
  }

  try {
    await getTransport().sendMail({
      from: { name: 'Finanztime Website', address: FROM },
      to: TO,
      replyTo: { name: fields.name, address: fields.email },
      subject,
      text,
      html,
    });
  } catch (err) {
    console.error('[kontakt] SMTP-Versand fehlgeschlagen:', err?.message || err);
    return send(res, 502, { ok: false, error: 'upstream' });
  }

  return done();
}
