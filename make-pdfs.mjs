/**
 * Erzeugt die drei Unterlagen-Checklisten als PDF (deutsche Fassung).
 * Quelle: checklists.json  ->  assets/downloads/finanztime-unterlagen-*.pdf
 *
 *   node make-pdfs.mjs
 *
 * Rendert ueber Headless Chrome (--print-to-pdf), keine zusaetzlichen Abhaengigkeiten.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const OUT = join(ROOT, 'assets', 'downloads');
const TMP = join(ROOT, '.pdf-build');

const data = JSON.parse(readFileSync(join(ROOT, 'checklists.json'), 'utf8')).de;
const logo = readFileSync(join(ROOT, 'assets', 'logo.png')).toString('base64');

const FILES = {
  angestellte: 'finanztime-unterlagen-angestellte',
  selbstaendige: 'finanztime-unterlagen-selbstaendige',
  objekt: 'finanztime-unterlagen-kaufobjekt',
};

const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function page(set) {
  const groups = set.groups.map((g) => {
    if (g.items.length === 1) {
      return `
      <section class="grp solo">
        <ul><li><span class="box"></span><span><b>${esc(g.h)}</b><em>${esc(g.items[0].t)}</em></span></li></ul>
      </section>`;
    }
    return `
      <section class="grp">
        <h2>${esc(g.h)}</h2>
        <ul>${g.items.map((i) => `<li><span class="box"></span><span>${esc(i.t)}</span></li>`).join('')}</ul>
      </section>`;
  }).join('');

  return `<!doctype html>
<html lang="de"><head><meta charset="utf-8">
<title>${esc(set.title)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,400..600&family=Hanken+Grotesk:wght@400;500;600&family=Spline+Sans+Mono:wght@500&display=swap" rel="stylesheet">
<style>
  @page { size:A4; margin:13mm 15mm 10mm; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:'Hanken Grotesk',system-ui,sans-serif; color:#141A33;
         font-size:9.5pt; line-height:1.45; -webkit-print-color-adjust:exact; print-color-adjust:exact; }

  header { display:flex; align-items:flex-end; justify-content:space-between; gap:16pt;
           border-bottom:1.6pt solid #E5323C; padding-bottom:7pt; margin-bottom:12pt; }
  header img { height:29pt; width:auto; }
  header .meta { font-family:'Spline Sans Mono',monospace; font-size:7.6pt; letter-spacing:.13em;
                 text-transform:uppercase; color:#6E7BA8; text-align:right; line-height:1.7; }

  h1 { font-family:'Newsreader',Georgia,serif; font-weight:500; letter-spacing:-.02em;
       font-size:19pt; line-height:1.12; margin:0 0 5pt; }
  .lede { color:#4A5478; max-width:118mm; margin:0 0 10pt; font-size:9pt; }

  .grp { break-inside:avoid; page-break-inside:avoid; margin-bottom:5pt; }
  .grp h2 { font-size:9.4pt; font-weight:600; margin:0 0 3.5pt; letter-spacing:-.005em;
            padding-bottom:3pt; border-bottom:.6pt solid #D7DDF0; }
  .grp ul { list-style:none; margin:0; padding:0; }
  .grp li { display:flex; gap:7pt; align-items:flex-start; padding:1.4pt 0; color:#2A3355; }
  .grp.solo { margin-bottom:2.5pt; }
  .grp.solo b { font-weight:600; color:#141A33; display:block; }
  .grp.solo em { font-style:normal; color:#5A6488; font-size:8.6pt; display:block; margin-top:.3pt; }
  .box { flex:none; width:9pt; height:9pt; margin-top:2pt; border:.9pt solid #9AA5CF; border-radius:2pt; }

  footer { margin-top:7pt; border-top:.6pt solid #D7DDF0; padding-top:4.5pt;
           font-size:7.4pt; color:#6E7BA8; display:flex; justify-content:space-between;
           gap:12pt; break-inside:avoid; }
  .note { margin-top:7pt; padding:6.5pt 10pt; background:#F3F5FC; border-left:2.4pt solid #E5323C;
          font-size:8.4pt; color:#3A4468; break-inside:avoid; }
</style></head>
<body>
  <header>
    <img src="data:image/png;base64,${logo}" alt="Finanztime">
    <div class="meta">Unterlagen-Checkliste<br>Baufinanzierung</div>
  </header>

  <h1>${esc(set.title)}</h1>
  <p class="lede">Vollständige Unterlagen sind der Unterschied zwischen zwei Wochen und zwei Monaten.
     Haken Sie ab, was Sie bereits vorliegen haben, und bringen Sie die Liste zum Erstgespräch mit.</p>

  ${groups}

  <div class="note">Nicht jede Zeile trifft auf jeden zu. Im Erstgespräch sagen wir Ihnen genau,
     was in Ihrem Fall gebraucht wird. Fragen vorab: 069 3535 9616 oder info@finanztime.com.</div>

  <footer>
    <span>Finanztime · Oeserstraße 20 · 65934 Frankfurt am Main</span>
    <span>069 3535 9616 · info@finanztime.com · Mo bis Fr 09:00 bis 18:00 Uhr</span>
  </footer>
</body></html>`;
}

if (!existsSync(CHROME)) {
  console.error('Google Chrome nicht gefunden unter:', CHROME);
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
mkdirSync(TMP, { recursive: true });

for (const [key, name] of Object.entries(FILES)) {
  const html = join(TMP, `${name}.html`);
  const pdf = join(OUT, `${name}.pdf`);
  writeFileSync(html, page(data[key]), 'utf8');
  execFileSync(CHROME, [
    '--headless', '--disable-gpu', '--no-pdf-header-footer',
    '--virtual-time-budget=12000',
    `--print-to-pdf=${pdf}`, `file://${html}`,
  ], { stdio: 'ignore' });
  console.log('geschrieben:', pdf.replace(ROOT + '/', ''));
}

rmSync(TMP, { recursive: true, force: true });
