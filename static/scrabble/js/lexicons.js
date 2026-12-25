// Word lists the game can use. Games without a `lexicon` field predate lexicons and use Collins.

export const LEXICONS = Object.freeze({
  nwl: { id: 'nwl', label: 'NWL', name: 'NWL2023 (North America)', file: 'words-nwl.gz' },
  collins: { id: 'collins', label: 'Collins', name: 'Collins (SOWPODS)', file: 'words.gz' },
});

export const LEGACY_LEXICON = 'collins';
export const DEFAULT_LEXICON = 'nwl';
const PREF_KEY = 'zach_scrabble_lexicon';

export function isLexicon(id) {
  return Object.prototype.hasOwnProperty.call(LEXICONS, id);
}

export function lexiconOf(state) {
  return isLexicon(state?.lexicon) ? state.lexicon : LEGACY_LEXICON;
}

export function lexiconFile(lexicon) {
  return (isLexicon(lexicon) ? LEXICONS[lexicon] : LEXICONS[LEGACY_LEXICON]).file;
}

export function lexiconLabel(lexicon) {
  return (isLexicon(lexicon) ? LEXICONS[lexicon] : LEXICONS[LEGACY_LEXICON]).label;
}

/** The player's chosen word list for new games (NWL unless they picked another). */
export function getPreferredLexicon() {
  try {
    const v = globalThis.localStorage?.getItem(PREF_KEY);
    return isLexicon(v) ? v : DEFAULT_LEXICON;
  } catch {
    return DEFAULT_LEXICON;
  }
}

export function setPreferredLexicon(lexicon) {
  if (!isLexicon(lexicon)) return;
  try {
    globalThis.localStorage?.setItem(PREF_KEY, lexicon);
  } catch { /* ignore */ }
}
