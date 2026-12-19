// SOWPODS dictionary for server-side move verification, bundled into the Worker as a Data module.
// Decoded at most once per isolate; concurrent requests share the same promise.

import wordsGz from '../../../static/scrabble/data/words.gz';
import { Dictionary, gunzipToString, decodeFrontCoded } from '../../../static/scrabble/js/dictionary.js';

let dictPromise = null;

export function getDictionary() {
  if (!dictPromise) {
    dictPromise = (async () => {
      const text = await gunzipToString(new Uint8Array(wordsGz));
      return new Dictionary(decodeFrontCoded(text));
    })().catch((err) => {
      dictPromise = null;
      throw err;
    });
  }
  return dictPromise;
}
