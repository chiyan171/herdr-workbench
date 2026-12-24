// The threads and the drafts of a pull request, as rows among those of a diff. Nothing here touches the app.
//
// A row of it: { kind: "talk", part, say, note, id }. `part` "head" opens and closes the thread `id`, "who" and "body" are its
// comments, "foot" is what can be done with it, "draft" is of the draft `id`, "apart" counts what has no line here.
// The words are in `say`, not in `text`: finding text and wrapping are for the code.
import { untab } from "./diff.js";
import { wrapEnds } from "./wrap.js";

const LONG = 8; // a thread with more lines is closed until the person opens it

function lines(text, columns) {
  return String(text ?? "").trim().replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b-\x1f\x7f]/g, "").split("\n").flatMap((raw) => {
    const line = untab(raw);
    let at = 0;
    return (wrapEnds(line, columns) ?? [line.length]).map((end) => line.slice(at, at = end));
  });
}

export function threadRows(thread, open, columns) {
  const row = (part, say, note = "") => ({ kind: "talk", part, say, note, id: thread.id, resolved: thread.resolved });
  const said = thread.comments.map((c) => lines(c.body, columns));
  const shows = open ?? (!thread.resolved && said.flat().length <= LONG);
  const state = [`${thread.comments.length} 条`, thread.resolved && "已解决", thread.outdated && "已过期", thread.comments[0].pending && "只有你能看到，网页上还没有提交"].filter(Boolean).join(" · ");
  if (!shows) return [row("head", `▸ ${thread.comments[0].author}：${said[0][0]}`, state)];
  return [row("head", "▾ 讨论", state), ...thread.comments.flatMap((c, i) => [row("who", c.author), ...said[i].map((line) => row("body", line))]), row("foot", "回复、解决，或交给 Agent…")];
}

function draftRows(draft, columns) {
  const said = lines(draft.body, columns), row = (say, note = "") => ({ kind: "talk", part: "draft", say, note, id: draft.id });
  return [row("✎ 草稿，还没有发送", draft.why ?? ""), ...said.slice(0, LONG).map((line) => row(line)), ...(said.length > LONG ? [row("…点开看全部")] : [])];
}

const keys = (row) => ("left" in row ? [row.left && `old${row.left.n}`, row.right && `new${row.right.n}`] : [row.old != null && `old${row.old}`, row.next != null && `new${row.next}`]);

/** The index of the row with line `line` of side `side`, or -1. */
export const rowOf = (rows, { side, line }) => rows.findIndex((row) => row.kind !== "gap" && row.kind !== "hunk" && row.kind !== "talk" && keys(row).includes(side + line));

/** `rows` with the talk under its lines. `folds`: { <thread>: open }. `old`: whether the old lines are those of the pull request. */
export function withTalk(rows, { threads, drafts, folds, columns, old = true }) {
  const at = new Map(), put = (key, more) => at.set(key, [...(at.get(key) ?? []), ...more]);
  const has = new Set(rows.flatMap((row) => (row.kind === "gap" || row.kind === "hunk" ? [] : keys(row))));
  let apart = 0;
  const place = (side, line, more) => { if (line != null && has.has(side + line) && (side === "new" || old)) put(side + line, more()); else apart++; };
  for (const t of threads) place(t.outdated ? null : t.side, t.outdated ? null : t.line, () => threadRows(t, folds.get(t.id), columns));
  for (const d of drafts) place(d.anchor.side, d.at ? d.at.line[d.anchor.side] : null, () => draftRows(d, columns));
  if (!threads.length && !drafts.length) return rows;
  const out = apart ? [{ kind: "talk", part: "apart", say: `${apart} 条讨论或草稿不在下面的行里（已过期，或这一行没有显示），点开查看`, note: "" }] : [];
  for (const row of rows) {
    out.push(row);
    if (row.kind !== "gap" && row.kind !== "hunk") for (const key of keys(row)) if (at.has(key)) { out.push(...at.get(key)); at.delete(key); }
  }
  return out;
}
