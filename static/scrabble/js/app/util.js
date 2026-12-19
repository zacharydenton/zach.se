export const STORAGE_KEY = 'zach_scrabble_saved_match_v2';
export const MUTE_KEY = 'zach_scrabble_muted';

// Build DOM from text only: children are strings (rendered as text) or Nodes. Never parses HTML.
export function h(tag, className, ...children) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

// Copy a mixin class's methods onto target.prototype (accessors included, constructor excluded).
export function mixin(target, ...sources) {
  for (const source of sources) {
    for (const key of Object.getOwnPropertyNames(source.prototype)) {
      if (key === 'constructor') continue;
      if (Object.prototype.hasOwnProperty.call(target.prototype, key)) throw new Error(`mixin collision: ${key}`);
      Object.defineProperty(target.prototype, key, Object.getOwnPropertyDescriptor(source.prototype, key));
    }
  }
}
