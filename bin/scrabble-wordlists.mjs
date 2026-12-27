#!/usr/bin/env node
// Build the Scrabble word lists (front-coded + gzip) in the games repo's games/scrabble/public/data/,
// which `npm run sync:site` there ships to static/scrabble/. Uses the legacy app's decoder in legacy/.
//
//   node bin/scrabble-wordlists.mjs                 # download NWL2023, write words-nwl.gz + lexicons.json
//   node bin/scrabble-wordlists.mjs --nwl FILE      # build NWL from a local copy instead
//   node bin/scrabble-wordlists.mjs --collins FILE  # also rebuild words.gz (Collins) from a word list
//
// Input lines may carry definitions ("AA rough, cindery lava [n AAS]"): only the first token is used.
// Output format (read by decodeFrontCoded in js/dictionary.js): for each word in sorted order,
// one char for the length of the prefix shared with the previous word (0-9, a-e = 10-14), then
// the rest of the word in uppercase.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { decodeFrontCoded } from '../legacy/scrabble/js/dictionary.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(ROOT, '../games/games/scrabble/public/data'); // shipped by the games repo build
const NWL_URL =
  'https://raw.githubusercontent.com/scrabblewords/scrabblewords/refs/heads/main/words/North-American/NWL2023.txt';
const PREFIX_CHARS = '0123456789abcde';

function parseWords(text) {
  const words = new Set();
  for (const line of text.split(/\r?\n/)) {
    const word = line.trim().split(/\s+/)[0]?.toUpperCase();
    if (word && /^[A-Z]{2,15}$/.test(word)) words.add(word);
  }
  return [...words].sort();
}

function frontCode(words) {
  let prev = '';
  let out = '';
  for (const word of words) {
    let n = 0;
    while (n < 14 && n < prev.length && n < word.length && prev[n] === word[n]) n++;
    out += PREFIX_CHARS[n] + word.slice(n);
    prev = word;
  }
  return out;
}

async function readSource(arg, fallbackUrl) {
  if (arg && !/^https?:/.test(arg)) return fs.readFileSync(arg, 'utf8');
  const url = arg || fallbackUrl;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  return res.text();
}

function encodeList(file, words) {
  const gz = zlib.gzipSync(Buffer.from(frontCode(words), 'latin1'), { level: 9 });
  // Normalize gzip OS header byte (offset 9) for reproducible SHA-256 across macOS/Linux/Windows
  gz[9] = 3;
  return {
    file,
    gz,
    meta: { file, count: words.length, bytes: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') },
  };
}

function writeAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, filePath);
}

function describeExisting(file) {
  const gz = fs.readFileSync(path.join(DATA, file));
  const text = zlib.gunzipSync(gz).toString('latin1');
  const count = decodeFrontCoded(text).size;
  return { file, count, bytes: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
}

const { values: opts } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    nwl: { type: 'string' },
    collins: { type: 'string' },
  },
});

const nwlWords = parseWords(await readSource(opts.nwl, NWL_URL));
if (nwlWords.length < 150000) throw new Error(`NWL looks truncated (${nwlWords.length} words)`);
const nwlBuilt = encodeList('words-nwl.gz', nwlWords);

let collinsBuilt = null;
let collinsMeta;
if (opts.collins) {
  const words = parseWords(await readSource(opts.collins));
  if (words.length < 200000) throw new Error(`Collins looks truncated (${words.length} words)`);
  collinsBuilt = encodeList('words.gz', words);
  collinsMeta = collinsBuilt.meta;
} else {
  collinsMeta = describeExisting('words.gz');
}

const manifest = {
  collins: { ...collinsMeta, source: 'Collins Scrabble Words (SOWPODS)' },
  nwl: { ...nwlBuilt.meta, source: 'NASPA Word List 2023 (scrabblewords/scrabblewords)' },
};

// Write all validated outputs atomically after every source succeeds
writeAtomic(path.join(DATA, nwlBuilt.file), nwlBuilt.gz);
if (collinsBuilt) writeAtomic(path.join(DATA, collinsBuilt.file), collinsBuilt.gz);
writeAtomic(path.join(DATA, 'lexicons.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
