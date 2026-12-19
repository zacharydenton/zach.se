#!/usr/bin/env node
// Build the Scrabble word lists shipped in static/scrabble/data/ (front-coded + gzip).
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
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'static/scrabble/data');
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
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
  return res.text();
}

function writeList(file, words) {
  const gz = zlib.gzipSync(Buffer.from(frontCode(words), 'latin1'), { level: 9 });
  fs.writeFileSync(path.join(DATA, file), gz);
  return { file, count: words.length, bytes: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
}

function describeExisting(file) {
  const gz = fs.readFileSync(path.join(DATA, file));
  const text = zlib.gunzipSync(gz).toString('latin1');
  let count = 0;
  for (let i = 0; i < text.length; i++) if (!(text.charCodeAt(i) >= 65 && text.charCodeAt(i) <= 90)) count++;
  return { file, count, bytes: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
}

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const nwlWords = parseWords(await readSource(opt('--nwl'), NWL_URL));
if (nwlWords.length < 150000) throw new Error(`NWL looks truncated (${nwlWords.length} words)`);
const nwl = writeList('words-nwl.gz', nwlWords);

let collins;
if (opt('--collins')) {
  const words = parseWords(await readSource(opt('--collins')));
  if (words.length < 200000) throw new Error(`Collins looks truncated (${words.length} words)`);
  collins = writeList('words.gz', words);
} else {
  collins = describeExisting('words.gz');
}

const manifest = {
  collins: { ...collins, source: 'Collins Scrabble Words (SOWPODS)' },
  nwl: { ...nwl, source: 'NASPA Word List 2023 (scrabblewords/scrabblewords)' },
};
fs.writeFileSync(path.join(DATA, 'lexicons.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify(manifest, null, 2));
