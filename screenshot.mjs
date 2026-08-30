#!/usr/bin/env node
// Usage: node screenshot.mjs <url> [label] [--width=1440] [--height=900] [--full]
// Saves to ./temporary screenshots/screenshot-N[-label].png via headless Chrome.
import { execFileSync } from 'node:child_process';
import { readdirSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DIR = join(decodeURIComponent(new URL('.', import.meta.url).pathname), 'temporary screenshots');
mkdirSync(DIR, { recursive: true });

const args = process.argv.slice(2);
const url = args.find(a => !a.startsWith('--')) || 'http://localhost:3000';
const label = args.filter(a => !a.startsWith('--'))[1];
const width = (args.find(a => a.startsWith('--width=')) || '').split('=')[1] || 1440;
const height = (args.find(a => a.startsWith('--height=')) || '').split('=')[1] || 900;

let n = 1;
for (const f of readdirSync(DIR)) {
  const m = f.match(/^screenshot-(\d+)/);
  if (m) n = Math.max(n, Number(m[1]) + 1);
}
const out = join(DIR, `screenshot-${n}${label ? '-' + label : ''}.png`);
const tmp = join(DIR, `.tmp-${n}.png`);

execFileSync(CHROME, [
  '--headless', '--disable-gpu', '--hide-scrollbars',
  '--force-device-scale-factor=1',
  `--window-size=${width},${height}`,
  `--screenshot=${tmp}`,
  '--virtual-time-budget=6000',
  url,
], { stdio: 'pipe' });

if (existsSync(tmp)) renameSync(tmp, out);
console.log(out);
