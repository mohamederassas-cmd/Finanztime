import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const ROOT = decodeURIComponent(new URL('.', import.meta.url).pathname);
const PORT = 3000;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/* Dev-Route fuer die Vercel-Funktion: auf Vercel wird serve.mjs nicht benutzt,
   lokal soll das Formular aber durchspielbar sein. Standardmaessig Trockenlauf,
   damit kein echter Versand ausgeloest wird (CONTACT_LIVE=1 hebt das auf). */
if (process.env.CONTACT_LIVE !== '1') process.env.CONTACT_DRYRUN = '1';
const kontakt = (await import('./api/kontakt.mjs')).default;

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path === '/api/kontakt') return void kontakt(req, res);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) throw new Error('forbidden');
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
