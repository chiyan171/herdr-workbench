// A space's color, kept in shared `space.colors` (id -> a palette name or "#rrggbb"), as Herdr's
// sheet-side keeps it: the sidebar gives each space one, and the space menu's Color row changes it.

import { layoutOptions } from "herdr";

// Sheet-side's palette and its names, in its order: the Color row's swatches, and what a new
// space is given (the least used first).
export const PALETTE = [
  ["ansi6", "Cyan"], ["ansi3", "Yellow"], ["ansi4", "Blue"],
  ["ansi5", "Magenta"], ["ansi2", "Green"], ["ansi1", "Red"],
];
export const DEFAULT_COLOR = PALETTE[0][0];

// What a stored color name looks like on a lettered square (the same in every mod that draws
// them): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

// The layout's Space marks option (Herdr's main and its clones): "color" draws sheet-side's dot,
// "letter" the lettered square. A layout without the option keeps the letters.
export const lettersOn = () => layoutOptions().space_marks !== "color";

// A space's color: a letter's square takes the strong one, a dot the theme's own color (as sheet-side).
export function markFill(t, color, letters) {
  const c = color ?? DEFAULT_COLOR;
  if (/^#[0-9a-f]{6}$/i.test(c)) return c;
  return letters ? (MARK[c] ?? t[c] ?? MARK[DEFAULT_COLOR]) : (t[c] ?? t[DEFAULT_COLOR]);
}
