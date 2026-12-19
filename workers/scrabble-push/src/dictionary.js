// Word lists for server-side move verification, bundled into the Worker as Data modules.
// Each list is decoded at most once per isolate, and only when a game using it needs it.

import collinsGz from '../../../static/scrabble/data/words.gz';
import nwlGz from '../../../static/scrabble/data/words-nwl.gz';
import { Dictionary, gunzipToString, decodeFrontCoded } from '../../../static/scrabble/js/dictionary.js';
import { LEGACY_LEXICON, isLexicon } from '../../../static/scrabble/js/lexicons.js';

const SOURCES = { collins: collinsGz, nwl: nwlGz };
const promises = new Map();
const loaded = new Map();

export function getDictionary(lexicon = LEGACY_LEXICON) {
  const id = isLexicon(lexicon) ? lexicon : LEGACY_LEXICON;
  if (!promises.has(id)) {
    promises.set(id, (async () => {
      const text = await gunzipToString(new Uint8Array(SOURCES[id]));
      const dict = new Dictionary(decodeFrontCoded(text));
      loaded.set(id, dict);
      return dict;
    })().catch((err) => {
      promises.delete(id);
      throw err;
    }));
  }
  return promises.get(id);
}

/** Synchronous lookup for replay: the Dictionary for a lexicon if already loaded (see loadDictionaries). */
export function loadedDictionary(lexicon) {
  return loaded.get(isLexicon(lexicon) ? lexicon : LEGACY_LEXICON) || null;
}

/** Load every listed lexicon (deduplicated). */
export function loadDictionaries(lexicons) {
  return Promise.all([...new Set(lexicons)].map((l) => getDictionary(l)));
}
