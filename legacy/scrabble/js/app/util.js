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

// Copy text to clipboard, falling back to an off-screen textarea when Clipboard API is blocked.
export async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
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
