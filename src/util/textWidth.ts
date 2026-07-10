/**
 * Terminal display-width helpers. `String.length` counts UTF-16 code units,
 * which misaligns tables when task text contains wide (CJK/emoji) characters or
 * splits surrogate pairs when truncating. These helpers measure and truncate by
 * display columns and sanitize control characters so a single row stays a single
 * row.
 */

/** True for characters that render two terminal columns wide. */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi
    (cp >= 0x3041 && cp <= 0x33ff) || // Hiragana, Katakana, CJK symbols
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Ext A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xa000 && cp <= 0xa4cf) || // Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe30 && cp <= 0xfe4f) || // CJK Compatibility Forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth signs
    (cp >= 0x1f000 && cp <= 0x1f0ff) || // Mahjong, dominoes, cards
    (cp >= 0x1f300 && cp <= 0x1faff) || // emoji & pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Unified Ideographs Ext B+
  );
}

/** Display columns for a single code point (0 for combining/zero-width). */
function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacritical marks
    (cp >= 0x200b && cp <= 0x200f) || // zero-width space .. RLM
    cp === 0xfeff // zero-width no-break space / BOM
  ) {
    return 0;
  }
  return isWide(cp) ? 2 : 1;
}

/** Display width of a string in terminal columns. */
export function stringWidth(input: string): number {
  let width = 0;
  for (const ch of input) {
    width += charWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

/**
 * Collapse runs of control characters (including newlines and tabs) into a
 * single space so multi-line or control-laden task text renders on one row.
 */
export function sanitizeCell(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/[\u0000-\u001f\u007f]+/g, " ");
}

/**
 * Truncate to at most `maxWidth` display columns, appending an ellipsis when
 * text is dropped. Iterates by code point so surrogate-pair emoji are never
 * split mid-character.
 */
export function truncateWidth(input: string, maxWidth: number): string {
  if (stringWidth(input) <= maxWidth) return input;
  const budget = Math.max(0, maxWidth - 1); // reserve a column for the ellipsis
  let width = 0;
  let out = "";
  for (const ch of input) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (width + w > budget) break;
    width += w;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/** Right-pad a string to `width` display columns with spaces. */
export function padWidth(input: string, width: number): string {
  return input + " ".repeat(Math.max(0, width - stringWidth(input)));
}
