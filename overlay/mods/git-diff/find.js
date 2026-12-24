// Finding text in the rows of a diff: plain text, whatever its case.

// The lower-case text of each row, side by side as two lines. A search is made at every key.
const lowered = new WeakMap();
const lower = (text) => { const low = text.toLowerCase(); return low.length === text.length ? low : text; }; // "İ" gets longer
const rowText = (row) => ("left" in row ? `${row.left?.text ?? ""}\n${row.right?.text ?? ""}` : row.text ?? "");

// The indexes of the rows with `query` in them.
export function findRows(rows, query) {
  const q = query.toLowerCase(), out = [];
  if (!q) return out;
  let texts = lowered.get(rows);
  if (!texts) lowered.set(rows, texts = rows.map((row) => lower(rowText(row))));
  for (let i = 0; i < texts.length; i++) if (texts[i].includes(q)) out.push(i);
  return out;
}

// Where `query` is in one line: [[start, end]].
export function findRanges(text, query) {
  const q = query.toLowerCase(), low = lower(text), out = [];
  if (q) for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, at + q.length)) out.push([at, at + q.length]);
  return out;
}

// The pieces of a line (syntax.js), cut where `ranges` begin and end. What is in one is `found`.
export function foundPieces(pieces, ranges) {
  const out = [];
  let at = 0, r = 0;
  for (const piece of pieces) {
    const end = at + piece.text.length;
    for (let from = at; from < end;) {
      while (ranges[r]?.[1] <= from) r++;
      const range = ranges[r], found = Boolean(range && range[0] <= from);
      const to = Math.min(end, range ? range[found ? 1 : 0] : end);
      out.push({ ...piece, text: piece.text.slice(from - at, to - at), found });
      from = to;
    }
    at = end;
  }
  return out;
}

// Which visual line of a wrapped row the first match is on: `ends` as in wrap.js.
export function foundPart(row, ends, query) {
  for (const [line, cuts] of "left" in row ? [[row.left, ends?.[0]], [row.right, ends?.[1]]] : [[row, ends?.[0]]]) {
    const at = findRanges(line?.text ?? "", query)[0]?.[0];
    if (at !== undefined) return cuts ? cuts.findIndex((end) => end > at) : 0;
  }
  return 0;
}
