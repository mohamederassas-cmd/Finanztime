/**
 * Regressionstest fuer api/kontakt.mjs.
 *
 * Laeuft vollstaendig offline: der SMTP-Transport wird ersetzt, es geht
 * garantiert keine Mail raus. Aufruf im Projektordner:
 *
 *   node test-kontakt.mjs
 */
import { Readable } from 'node:stream';
import nodemailer from 'nodemailer';

/* SMTP wird ersetzt, bevor der Handler seinen Transport anlegt (er tut das erst
   bei der ersten Anfrage). Es geht garantiert keine Mail raus. */
process.env.SMTP_USER = 'info@finanztime.com';
process.env.SMTP_PASS = 'test';
delete process.env.CONTACT_DRYRUN;

let upstreamCalls = [];
let smtpError = null;
nodemailer.createTransport = () => ({
  sendMail: async (mail) => {
    if (smtpError) throw smtpError;
    upstreamCalls.push(mail);
    return { messageId: 'test' };
  },
});

const handler = (await import('./api/kontakt.mjs')).default;

let ipCounter = 0;
function makeReq(body, { method = 'POST', accept = 'application/json', ip } = {}) {
  const raw = new URLSearchParams(body).toString();
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.method = method;
  req.headers = {
    'content-type': 'application/x-www-form-urlencoded',
    accept,
    'x-forwarded-for': ip || `10.0.0.${++ipCounter}`,
  };
  req.socket = { remoteAddress: '10.0.0.1' };
  return req;
}
function makeRes() {
  const res = { statusCode: 200, headers: {}, body: '' };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (b) => { res.body = b || ''; res.done = true; };
  return res;
}
async function call(body, opts) {
  upstreamCalls = [];
  const res = makeRes();
  await handler(makeReq(body, opts), res);
  return { status: res.statusCode, body: res.body, headers: res.headers, sent: upstreamCalls };
}

const OLD = Date.now() - 30000; // Formular vor 30 s geladen
const valid = () => ({
  Name: 'Testkunde Muster', 'E-Mail': 'test@example.com', Telefon: '0170 1111111',
  Anliegen: 'Baufinanzierung', Nachricht: 'Bitte um Rueckruf zu einer Baufinanzierung.',
  Datenschutz: 'ja', ts: String(OLD), _honey: '', website: '',
});

let pass = 0, fail = 0;
function check(name, cond, info = '') {
  if (cond) { pass++; console.log(`  OK    ${name}`); }
  else { fail++; console.log(`  FEHL  ${name} ${info}`); }
}

console.log('\n== Zustellung ==');
let r = await call(valid());
check('gueltige Anfrage wird zugestellt', r.status === 200 && r.sent.length === 1);
check('Betreff ohne Spam-Markierung', r.sent[0]?.subject === 'Neue Anfrage über finanztime.com: Baufinanzierung', r.sent[0]?.subject);
check('Zieladresse info@finanztime.com', r.sent[0]?.to === 'info@finanztime.com', r.sent[0]?.to);
check('Antwort-an ist der Absender der Anfrage', r.sent[0]?.replyTo?.address === 'test@example.com', JSON.stringify(r.sent[0]?.replyTo));
check('alle Felder im Mailtext', ['Testkunde Muster','test@example.com','Baufinanzierung','0170 1111111','Bitte um Rueckruf'].every(v => r.sent[0]?.text.includes(v)));
check('HTML maskiert Sonderzeichen', !/<script/i.test(r.sent[0]?.html || ''));

r = await call(valid(), { accept: 'text/html' });
check('ohne JS: 303 auf /?gesendet=1#kontakt', r.status === 303 && r.headers.location === '/?gesendet=1#kontakt', r.status + ' ' + r.headers.location);

console.log('\n== Methoden ==');
r = await call(valid(), { method: 'GET' });
check('GET wird mit 405 abgelehnt', r.status === 405 && r.sent.length === 0);

console.log('\n== Honeypots ==');
r = await call({ ...valid(), _honey: 'bot' });
check('Honeypot _honey: still verworfen, kein Versand', r.status === 200 && r.sent.length === 0);
r = await call({ ...valid(), website: 'http://spam.example' });
check('Honeypot website: still verworfen, kein Versand', r.status === 200 && r.sent.length === 0);

console.log('\n== Zeitfalle ==');
r = await call({ ...valid(), ts: String(Date.now() - 500) });
check('unter 3 s ausgefuellt: verworfen', r.status === 200 && r.sent.length === 0);
r = await call({ ...valid(), ts: String(Date.now() - 7 * 3600e3) });
check('aelter als 6 h: verworfen', r.status === 200 && r.sent.length === 0);
r = await call({ ...valid(), ts: String(Date.now() - 3100) });
check('knapp ueber 3 s: zugestellt', r.status === 200 && r.sent.length === 1);

console.log('\n== Pflichtfelder / Einwilligung ==');
for (const [label, patch] of [
  ['Name zu kurz', { Name: 'A' }],
  ['E-Mail fehlt', { 'E-Mail': '' }],
  ['E-Mail ungueltig', { 'E-Mail': 'keine-mail' }],
  ['E-Mail ohne TLD', { 'E-Mail': 'a@b' }],
  ['Anliegen leer', { Anliegen: '' }],
  ['Anliegen nicht aus der Liste', { Anliegen: 'Hackversuch' }],
  ['Einwilligung fehlt', { Datenschutz: '' }],
  ['Nachricht ueber 5000 Zeichen', { Nachricht: 'x'.repeat(5001) }],
]) {
  r = await call({ ...valid(), ...patch });
  check(label + ' -> 400', r.status === 400 && r.sent.length === 0, `(${r.status})`);
}
for (const topic of ['Baufinanzierung', 'Privatkredit', 'Umschuldung', 'Sonstiges']) {
  r = await call({ ...valid(), Anliegen: topic });
  check(`Anliegen "${topic}" akzeptiert`, r.status === 200 && r.sent.length === 1);
}
r = await call({ ...valid(), Telefon: '' });
check('Telefon optional', r.status === 200 && r.sent.length === 1);

console.log('\n== Rate-Limit (gleiche IP) ==');
const IP = '203.0.113.77';
r = await call(valid(), { ip: IP });
check('1. Anfrage durch', r.status === 200 && r.sent.length === 1);
r = await call(valid(), { ip: IP });
check('2. Anfrage sofort danach -> 429', r.status === 429 && r.sent.length === 0, `(${r.status})`);

console.log('\n== Spam-Heuristik (wird zugestellt, aber markiert) ==');
const spamCases = [
  ['3 Links im Text', { Nachricht: 'Hi http://a.example http://b.example www.c.example' }],
  ['BBCode-Link', { Nachricht: 'Schau hier [url=http://spam.example]klick[/url]' }],
  ['HTML-Link', { Nachricht: 'Angebot <a href="http://spam.example">hier</a>' }],
  ['Link + Spamwort', { Nachricht: 'We offer link building services, see http://seo.example' }],
  ['kyrillische Massenmail', { Nachricht: 'Здравствуйте уважаемый клиент, предложение' }],
  ['URL im Namensfeld', { Name: 'http://spam.example' }],
];
for (const [label, patch] of spamCases) {
  r = await call({ ...valid(), ...patch });
  check(label + ' -> [Spamverdacht], aber zugestellt',
    r.status === 200 && r.sent.length === 1 && r.sent[0].subject.startsWith('[Spamverdacht]'),
    `(${r.sent[0]?.subject})`);
}
const cleanCases = [
  ['echte Anfrage mit einem Link', { Nachricht: 'Das Objekt finden Sie unter https://immobilienscout24.de/expose/123' }],
  ['normale deutsche Anfrage', { Nachricht: 'Wir moechten eine Wohnung in Frankfurt kaufen und brauchen Beratung.' }],
  ['tuerkische Anfrage', { Nachricht: 'Merhaba, Frankfurt icin bir konut kredisi hakkinda bilgi almak istiyorum.' }],
];
for (const [label, patch] of cleanCases) {
  r = await call({ ...valid(), ...patch });
  check(label + ' -> nicht markiert',
    r.status === 200 && r.sent.length === 1 && !r.sent[0].subject.startsWith('[Spamverdacht]'),
    `(${r.sent[0]?.subject})`);
}

console.log('\n== SMTP ==');
r = await call({ ...valid(), Name: 'Böse <script>alert(1)</script>' });
check('HTML-Injektion im Namen wird maskiert',
  r.status === 200 && r.sent[0].html.includes('&lt;script&gt;') && !r.sent[0].html.includes('<script>'));

smtpError = new Error('535 Authentication failed');
r = await call(valid());
check('SMTP-Fehler -> 502, kein falsches OK', r.status === 502 && r.sent.length === 0, `(${r.status})`);
smtpError = null;

r = await call(valid());
check('nach behobenem Fehler wieder 200', r.status === 200 && r.sent.length === 1, `(${r.status})`);

console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
process.exit(fail ? 1 : 0);
