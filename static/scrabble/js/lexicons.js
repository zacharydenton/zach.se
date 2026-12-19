// Word lists the game can use. Games without a `lexicon` field predate lexicons and use Collins.

export const LEXICONS = Object.freeze({
  collins: { id: 'collins', label: 'Collins', file: 'words.gz' },
});

export const LEGACY_LEXICON = 'collins';
export const DEFAULT_LEXICON = 'collins';

export function lexiconOf(state) {
  return LEXICONS[state?.lexicon] ? state.lexicon : LEGACY_LEXICON;
}

export function lexiconFile(lexicon) {
  return (LEXICONS[lexicon] || LEXICONS[LEGACY_LEXICON]).file;
}
