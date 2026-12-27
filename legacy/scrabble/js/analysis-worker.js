// Module worker: move analysis off the main thread (hints, post-game review).
// Messages in:  { id, type: 'best', board, rack, lexicon, limit } | { id, type: 'review', history, lexicon }
// Messages out: { id, progress: [done, total] } ... then { id, ok: true, result } | { id, ok: false, error }

import { Dictionary } from './dictionary.js';
import { rankMoves, reviewGame } from './analysis.js';
import { lexiconFile } from './lexicons.js';

const dictionaries = new Map();

function loadDictionary(lexicon) {
  const file = lexiconFile(lexicon);
  if (!dictionaries.has(file)) {
    const dict = new Dictionary();
    dictionaries.set(file, dict.load(new URL(`../data/${file}`, import.meta.url).href).catch((err) => {
      dictionaries.delete(file);
      throw err;
    }));
  }
  return dictionaries.get(file);
}

self.onmessage = async (event) => {
  const { id, type } = event.data || {};
  try {
    const dict = await loadDictionary(event.data.lexicon);
    let result;
    if (type === 'best') {
      const { board, rack, limit = 5 } = event.data;
      result = rankMoves(board, rack, dict).slice(0, limit);
    } else if (type === 'review') {
      result = reviewGame(event.data.history, dict, {
        onProgress: (done, total) => self.postMessage({ id, progress: [done, total] }),
      });
    } else if (type === 'warm') {
      result = true;
    } else {
      throw new Error(`Unknown request ${type}`);
    }
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
