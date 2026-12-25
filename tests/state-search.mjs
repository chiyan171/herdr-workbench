// Walks through every state that a small set of actions can reach, breadth first, so the first violation comes with the
// shortest way to it. For the tests named proof-*. Within the bounds it is told (`depth`, or none when the states run out) it
// leaves nothing out; beyond them it says nothing.
// PROOF=big takes the larger bounds that each test names.
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

export const BIG = process.env.PROOF === "big";

/**
 * `next(state)`: [[label, state after it], …], or a promise of that. A state is plain data and is never changed. `wrong(state)`: what must not be, or "".
 * An action that throws a Wrong is a violation too. States with the same `key` are one.
 * { states, depth, all: whether nothing is left, violation: null or { why, steps } }
 */
export async function search({ start, next, wrong = () => "", key = JSON.stringify, depth = Infinity, most = 5_000_000 }) {
  const seen = new Set([key(start)]), steps = (n, last) => { const way = last ? [last] : []; for (; n.from; n = n.from) way.unshift(n.label); return way; };
  let level = [{ state: start, from: null, label: "" }], at = 0;
  const bad = wrong(start);
  if (bad) return { states: 1, depth: 0, all: false, violation: { why: bad, steps: [] } };
  for (; level.length && at < depth; at++) {
    const after = [];
    for (const node of level) {
      let moves;
      try { moves = await next(node.state); } catch (e) {
        if (!(e instanceof Wrong)) throw e;
        return { states: seen.size, depth: at + 1, all: false, violation: { why: e.message, steps: steps(node, e.step) } };
      }
      for (const [label, state] of moves) {
        const k = key(state);
        if (seen.has(k)) continue;
        seen.add(k);
        const child = { state, from: node, label }, why = wrong(state);
        if (why) return { states: seen.size, depth: at + 1, all: false, violation: { why, steps: steps(child) } };
        after.push(child);
        assert.ok(seen.size <= most, `more than ${most} states`);
      }
    }
    level = after;
  }
  return { states: seen.size, depth: at, all: !level.length, violation: null };
}
export class Wrong extends Error { constructor(why, step) { super(why); this.step = step; } }

/** Fails with the way to the violation. Else says in one line how far the search went. */
export function holds(t, what, r) {
  if (r.violation) assert.fail(`${what}: ${r.violation.why}\n    ${r.violation.steps.join("\n    ")}`);
  assert.ok(r.states > 9, `${what}: ${r.states} states, so nothing was tried`);
  t.diagnostic(`${what}: ${r.states} states, ${r.all ? "all there are" : `every way of up to ${r.depth} steps`}`);
}
/** The same search on code that was broken on purpose has to find something, or it shows nothing. */
export const finds = (what, r) => assert.ok(r.violation, `the search does not see that ${what}`);

// ---- the real modules, with what they import from Herdr or Node replaced, and what they keep to themselves in reach

const asked = new Map();
let count = 0;
registerHooks({
  resolve(spec, ctx, nextResolve) {
    const from = asked.get(ctx.parentURL);
    if (from?.stubs && Object.hasOwn(from.stubs, spec)) return { url: `data:text/javascript,${encodeURIComponent(from.stubs[spec])}`, shortCircuit: true };
    const found = nextResolve(spec, ctx);
    // What a module of ours imports from beside it gets the same stand-ins.
    if (!from?.stubs || !/^\.\.?\//.test(spec)) return found;
    const url = `${found.url}?of=${from.n}`;
    if (!asked.has(url)) asked.set(url, { ...from, expose: [] });
    return { ...found, url };
  },
  load(url, ctx, nextLoad) {
    const o = asked.get(url);
    if (!o) return nextLoad(url, ctx);
    let source = fs.readFileSync(fileURLToPath(url.replace(/\?.*$/, "")), "utf8");
    for (const [from, to] of o.change ?? []) if (source.includes(from)) { source = source.replace(from, () => to); o.change.done = (o.change.done ?? 0) + 1; }
    return { format: "module", shortCircuit: true, source: `${source}\n${o.expose.length ? `export { ${o.expose.join(", ")} };` : ""}\n${o.globals ? `import { ${o.globals} } from "globals";` : ""}` };
  },
});
/** A copy of a module of its own. `expose`: names it does not export. `change`: [text, other text], to break it on purpose. `stubs`: source by name of an import,
 * also for the modules it imports from beside it. `globals`: names, such as "Date, setTimeout", that these get from the stub "globals". */
export async function load(file, { expose = [], change = [], stubs = null, globals = "" } = {}) {
  const n = ++count, url = `${new URL(`../${file}`, import.meta.url)}?of=${n}`;
  asked.set(url, { n, expose, change, stubs, globals });
  const made = await import(url);
  assert.equal(change.done ?? 0, change.length, `${file} no longer has the text that is to be broken`);
  return made;
}
