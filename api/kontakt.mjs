/**
 * Kontaktformular-Proxy (Vercel Serverless Function, Node).
 *
 * Warum: Vorher zeigte das Formular direkt auf formsubmit.co/<Adresse>. Damit standen
 * Endpoint und Zieladresse im Quelltext, jeder Bot konnte ohne die Seite zu oeffnen
 * dorthin posten, und jede Pruefung im Browser war wirkungslos. Hier laufen die
 * Pruefungen serverseitig, erst danach geht die Anfrage an FormSubmit.
 *
 * Umgebungsvariablen (beide optional):
 *   CONTACT_TO       Zieladresse, Vorgabe info@finanztime.com
 *   CONTACT_DRYRUN   '1' = alles pruefen, aber nichts versenden (lokale Tests)
 *   CONTACT_REFERER  Referer, den FormSubmit sieht. Ohne Angabe die eigene Domain
 *                    aus dem Request. FormSubmit lehnt Aufrufe ohne Referer ab
 *                    ("Make sure you open this page through a web server").
 */

const TO      = process.env.CONTACT_TO || 'info@finanztime.com';
const DRYRUN  = process.env.CONTACT_DRYRUN === '1';
const UPSTREAM = 'https://formsubmit.co/ajax/' + encodeURIComponent(TO);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
         + '(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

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

  const payload = {
    _subject: (suspicious ? '[Spamverdacht] ' : '') + 'Neue Anfrage über finanztime.com',
    _template: 'table',
    Name: fields.name,
    'E-Mail': fields.email,
    Telefon: fields.phone || '(nicht angegeben)',
    Anliegen: fields.topic,
    Nachricht: fields.message || '(keine Nachricht)',
    Datenschutz: fields.consent,
  };
  if (suspicious) payload.Hinweis = 'Automatische Spam-Prüfung hat diese Anfrage als auffällig eingestuft.';

  if (DRYRUN) return done();

  /* FormSubmit prueft den Referer und weist Aufrufe ohne ihn ab. Wir schicken die
     eigene Domain mit, damit der Aufruf von Server zu Server durchgeht. */
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host  = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const referer = process.env.CONTACT_REFERER || (host ? `${proto}://${host}/` : 'https://finanztime.com/');

  try {
    const upstream = await fetch(UPSTREAM, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-Language': 'de-DE,de;q=0.9',
        'Referer': referer,
        'Origin': referer.replace(/\/$/, ''),
        /* FormSubmit liegt hinter Cloudflare. Ohne Browser-Kennung beantwortet
           Cloudflare den Aufruf aus dem Rechenzentrum mit einer 403-Challenge. */
        'User-Agent': UA,
      },
      body: JSON.stringify(payload),
    });

    /* FormSubmit antwortet auch im Fehlerfall mit HTTP 200 und
       {"success":"false", ...} - etwa solange das Formular nicht aktiviert ist.
       Der Statuscode allein reicht deshalb nicht, sonst melden wir dem Besucher
       einen Versand, der nie stattgefunden hat. */
    const text = await upstream.text();
    let ok = upstream.ok;
    let message = '';
    try {
      const data = JSON.parse(text);
      message = String(data.message || '');
      if (data.success !== undefined) ok = String(data.success) === 'true';
    } catch {
      /* keine JSON-Antwort: beim Statuscode bleiben */
    }
    if (!ok) {
      console.error('[kontakt] FormSubmit hat abgelehnt:', upstream.status, message || text.slice(0, 300));
      return send(res, 502, { ok: false, error: 'upstream' });
    }
  } catch (err) {
    console.error('[kontakt] FormSubmit nicht erreichbar:', err?.message || err);
    return send(res, 502, { ok: false, error: 'upstream' });
  }

  return done();
}
