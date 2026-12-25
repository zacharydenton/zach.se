import { lexiconFile } from './lexicons.js';

// Async loader & decoder for front-coded, gzip-compressed word lists (data/words.gz = Collins,
// data/words-nwl.gz = NWL2023; see lexicons.js and bin/scrabble-wordlists.mjs)

const PREFIX_MAP = new Map([
  ['0', 0], ['1', 1], ['2', 2], ['3', 3], ['4', 4],
  ['5', 5], ['6', 6], ['7', 7], ['8', 8], ['9', 9],
  ['a', 10], ['b', 11], ['c', 12], ['d', 13], ['e', 14],
]);

/**
 * Decode a front-coded dictionary string into a Set of uppercase words.
 * Format: repeating <prefixLenChar><UPPERCASE_SUFFIX>
 */
export function decodeFrontCoded(encoded) {
  const words = new Set();
  let prev = '';
  let i = 0;
  const len = encoded.length;

  while (i < len) {
    const prefixLen = PREFIX_MAP.get(encoded[i]);
    if (prefixLen === undefined) {
      i++;
      continue;
    }
    i++;
    const start = i;
    while (i < len) {
      const code = encoded.charCodeAt(i);
      if (code >= 65 && code <= 90) {
        i++;
      } else {
        break;
      }
    }
    const word = prev.slice(0, prefixLen) + encoded.slice(start, i);
    if (word.length >= 2 && word.length <= 15) words.add(word);
    prev = word;
  }
  return words;
}

/**
 * Decompress a gzipped ArrayBuffer / ReadableStream into UTF-8 text using Web Streams.
 */
export async function gunzipToString(responseOrBytes) {
  let bytes;
  if (responseOrBytes instanceof Uint8Array) {
    bytes = responseOrBytes;
  } else if (responseOrBytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(responseOrBytes);
  } else if (responseOrBytes && typeof responseOrBytes.arrayBuffer === 'function') {
    bytes = new Uint8Array(await responseOrBytes.arrayBuffer());
  } else {
    throw new Error('Unsupported input for gunzipToString');
  }

  // If a CDN/host already transparently gunzipped via Content-Encoding, decode directly
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!isGzip) {
    return new TextDecoder().decode(bytes);
  }

  if (typeof DecompressionStream !== 'function') {
    const err = new Error('Browser does not support DecompressionStream("gzip")');
    err.nonRetryable = true;
    throw err;
  }
  const stream = new Blob([bytes]).stream();
  const decompressed = stream.pipeThrough(new DecompressionStream('gzip'));
  return new Response(decompressed).text();
}

export class Dictionary {
  constructor(wordsSet = null) {
    this.words = wordsSet;
    this.loadingPromise = null;
    this.error = null;
  }

  isLoaded() {
    return this.words instanceof Set && this.words.size > 0;
  }

  get size() {
    return this.words ? this.words.size : 0;
  }

  async load(url = 'data/words.gz') {
    if (this.isLoaded()) return this;
    if (this.loadingPromise) return this.loadingPromise;

    this.loadingPromise = (async () => {
      const delays = [0, 1200, 3000];
      let lastErr = null;
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt] > 0) {
          await new Promise((r) => setTimeout(r, delays[attempt]));
        }
        let timer = null;
        try {
          const opts = {};
          if (typeof AbortController !== 'undefined') {
            const ctrl = new AbortController();
            timer = setTimeout(() => ctrl.abort(), 20000);
            opts.signal = ctrl.signal;
          }
          const res = await fetch(url, opts);
          if (!res.ok) {
            const err = new Error(`Dictionary fetch failed (${res.status})`);
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
              err.nonRetryable = true;
            }
            throw err;
          }
          const encoded = await gunzipToString(res);
          const words = decodeFrontCoded(encoded);
          if (words.size < 1000) throw new Error('Dictionary response was empty or invalid');
          this.words = words;
          this.error = null;
          return this;
        } catch (err) {
          lastErr = err;
          if (err?.nonRetryable) break;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      this.error = lastErr;
      this.loadingPromise = null;
      throw lastErr;
    })();

    return this.loadingPromise;
  }

  isValidWord(word) {
    if (!this.words || typeof word !== 'string') return false;
    return this.words.has(word.trim().toUpperCase());
  }
}

export const defaultDictionary = new Dictionary();

const byFile = new Map([['words.gz', defaultDictionary]]);

/** The (possibly not yet loaded) Dictionary instance for a lexicon id; unknown ids mean Collins. */
export function dictionaryFor(lexicon) {
  const file = lexiconFile(lexicon);
  let dict = byFile.get(file);
  if (!dict) {
    dict = new Dictionary();
    byFile.set(file, dict);
  }
  return dict;
}

/** Load (once) and return the Dictionary for a lexicon id. */
export function getDictionary(lexicon) {
  return dictionaryFor(lexicon).load(new URL(`../data/${lexiconFile(lexicon)}`, import.meta.url).href);
}

/** The Dictionary for a lexicon if it is already loaded, else null (synchronous). */
export function getLoadedDictionary(lexicon) {
  const dict = byFile.get(lexiconFile(lexicon));
  return dict?.isLoaded() ? dict : null;
}
