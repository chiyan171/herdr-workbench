// What a person writes in a Git view stays theirs: the commit message, notes and drafts on a diff, and marks on files.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { click, cx, dice, find, GitDiff, GitPanel, go, panel, posix, read, repo, says, settle, sorted, spaces, tmp, W } from "./git-local-harness.mjs";

const review = await import("../overlay/mods/git-diff/review.js");
const diff = await import("../overlay/mods/git-diff/diff.js");
const store = await import("../overlay/mods/git-diff/pr-store.js");
const { default: ReviewNotes } = await import("../overlay/mods/git-diff/notes.js");

// The text field with the undo it has in Herdr: what is typed or put in is one step, and set_value drops them all.
class Field extends W.Text {
  steps = [];
  type(text) { this.steps.push(this.text); super.type(text); }
  replace(text) { this.steps.push(this.text); super.replace(text); this.heard.change?.({}, cx); }
  set_value(text) { this.steps = []; super.set_value(text); }
  undo() { if (this.steps.length) super.type(this.steps.pop()); }
}
Object.assign(Field, { new: (o = {}) => Object.assign(new Field(), { text: o.value ?? "", heard: {} }) });

test("GW1: a repository has one commit message in every view, over restarts too: what a person wrote last, or took from what was generated", posix, async (t) => {
  const real = W.exec, plain = W.Text.new, store = path.join(tmp, "data", "git-panel");
  W.Text.new = Field.new;
  t.after(() => { W.exec = real; W.Text.new = plain; fs.rmSync(store, { recursive: true, force: true }); });
  let undone = 0;
  for (let seed = 1; seed <= 2; seed++) {
    const d = dice(seed), repos = [repo(1), repo(1)], held = [], said = [];
    for (const r of repos) r.put("new.txt", "x");
    spaces([repos[0].root], [repos[1].root], [path.join(repos[0].root, "in")]);
    // A program that writes messages, which answers when the test lets it.
    W.exec = (cmd, args, o) => {
      if (args[2] !== "writer") return /git/.test(`${cmd} ${args.join(" ")}`) ? real(cmd, args, o) : Promise.resolve({ code: 1, stdout: "", stderr: "" });
      W.loops++;
      return new Promise((ok) => { held.push((text) => { W.loops--; ok({ code: 0, stdout: `${text}\n`, stderr: "" }); }); });
    };
    const mine = [0, 0].map(() => ""), key = (r) => JSON.stringify([null, r.root]), what = (i) => i % 2;
    // The version before kept them in each view: each of them is still there, one under the other.
    fs.rmSync(store, { recursive: true, force: true }); fs.mkdirSync(store, { recursive: true });
    const old = Array.from({ length: d.n(4) }, (_, i) => [d.n(2), `old ${i}`]);
    old.forEach(([r, text], i) => fs.writeFileSync(path.join(store, `store-${i}.json`), JSON.stringify({ commitDrafts: JSON.stringify({ [key(repos[r])]: text }) })));
    const open = async () => { const p = new GitPanel(); p.init({}, cx); await settle(); p.refresh(cx); await settle(); return { p, wrote: new Map(), offer: new Map() }; };
    let views = [await open(), await open()], at = 0;
    for (const r of [0, 1]) {
      go(r); for (const v of views) { v.p.refresh(cx); await settle(); }
      mine[r] = views[0].p.input.value();
      for (const [k, text] of old) assert.equal(mine[r].includes(text), k === r, `seed ${seed}: ${text} of ${k} in ${r}: ${mine[r]}`);
    }
    at = 1;
    const look = async (where) => {
      for (const { p } of views) { p.render(cx); await settle(); assert.deepEqual([p.input.value(), p.message], [mine[what(at)], mine[what(at)]], where); }
    };
    const DO = {
      async go() { at = d.n(3); go(at); for (const v of views) v.p.refresh(cx); await settle(); },
      async type(v) { const text = d.chance(0.2) ? "" : `typed ${said.length}`; v.p.input.type(text); mine[what(at)] = text; },
      async generate(v, where) {
        const r = what(at), before = held.length;
        v.p.generate(cx); await settle();
        if (held.length === before) return;
        const text = `generated ${said.length}`;
        // Something is typed or another space is shown while it writes.
        for (const other of ["type", "go", "type"]) if (d.chance(0.3)) { said.push(`${other} meanwhile`); await DO[other](d.one(views)); await look(where); }
        held.pop()(text); await settle();
        if (!mine[r].trim() || mine[r] === v.wrote.get(r)) { mine[r] = text; v.wrote.set(r, text); v.offer.delete(r); } else { v.offer.set(r, text); }
      },
      async replace(v, where) { await DO.type(v); await DO.generate(v, where); await DO.take(v, where); },
      async take(v, where) {
        const r = what(at), text = v.offer.get(r), was = mine[r];
        assert.equal(Boolean(find(v.p, "git-use-generated")), Boolean(text), `${where}: what was generated is offered`);
        if (!text) return;
        await click(v.p, "git-use-generated");
        mine[r] = text; v.wrote.set(r, text); v.offer.delete(r);
        await look(where);
        if (d.chance(0.6)) { v.p.input.undo(); mine[r] = was; undone++; }
      },
      async restart() { for (const v of views) v.p.close(); W.shared = JSON.parse(JSON.stringify(W.shared)); views = [await open(), await open()]; },
      async commit(v) {
        const r = what(at), message = mine[r].trim();
        repos[r].put("new.txt", `${said.length}`); v.p.refresh(cx); await settle();
        v.p.commit(cx); await settle();
        if (!message) return;
        assert.equal(repos[r].git("log", "-1", "--format=%B").trim(), message);
        mine[r] = "";
        for (const x of views) if (x === v) x.offer.delete(r);
        repos[r].put("new.txt", `${said.length} more`);
        for (const x of views) x.p.refresh(cx); await settle();
      },
    };
    for (let step = 0; step < 18; step++) {
      const name = d.one(["go", "type", "type", "generate", "generate", "take", "replace", "replace", "restart", "commit"]), where = `seed ${seed}: ${[...said, name].join(", ")}`;
      said.push(name);
      await DO[name](d.one(views), where);
      await look(where);
    }
    for (const v of views) v.p.close();
  }
  assert.ok(undone > 1, "no text that was taken was ever undone");
});

test("GW2: a note that was not saved is there again, however its dialog went, and it only ever goes to an agent, a picture to that one's machine", posix, async () => {
  const d = dice(4), agent = (i) => ({ address: `a${i}`, state: d.one(["running", "running", "exited"]), machine: d.one([null, "box"]), status: d.one(["idle", "working", "done"]), cwd: "/w", title: `agent ${i}`, program: { key: "claude", name: "Claude Code", agent: true } });
  const shell = (i) => ({ address: `s${i}`, state: "running", machine: null, cwd: "/w", status: null, program: { key: "shell", name: "zsh", shell: true, agent: false } });
  spaces(["/w"]);
  W.answer = (_cmd, args) => (args[0] === "put" ? { code: 0, stdout: JSON.stringify({ path: `/there/${args[2]}.png` }), stderr: "" } : null);
  const waits = { note: [], ask: [] };
  for (let i = 0; i < 150; i++) {
    const kind = d.one(["note", "ask"]), picture = `/tmp/shot ${i}.png`, where = `seed 4, dialog ${i}, ${kind}`;
    W.terminals = Array.from({ length: d.n(4) }, (_, k) => (d.chance(0.5) ? agent(k) : shell(k)));
    const live = W.terminals.filter((x) => x.program.agent && x.state !== "exited");
    const v = new ReviewNotes();
    W.closed = false; W.ran.length = 0;
    v.init({ overlay: "o", reviewNotes: { key: "k", root: "/w", on: null, source: { kind: "work" }, path: "a.js", ...(kind === "ask" ? { ask: { title: "t", detail: "d", prompt: `look at ${picture}`, picture } } : { choices: [{ side: "new", line: 1, text: "x" }] }) } }, null, cx);
    await settle();
    // The newest that waits is in the field.
    assert.equal(v.input.value(), waits[kind].pop() ?? "", where);
    if (d.chance(0.8)) v.input.type(d.chance(0.15) ? "" : `words ${i}`);
    const text = v.input.value(), end = d.one(["close", "close", "leave", "save", "send"]);
    if (end === "leave") {
      await click(v, "cancel");
      assert.equal(W.closed, !text, `${where}: Cancel asks`);
      if (text && d.chance(0.5)) { await click(v, "leave-drop"); assert.ok(W.closed, where); v.close(); continue; }
      if (text) { await click(v, "leave-stay"); assert.ok(!W.closed && v.input.value() === text, where); }
    } else if (end === "save" && kind === "note" && text) { await click(v, "save"); v.close(); assert.equal(W.shared.k.notes.at(-1).body, text, where); continue; }
    else if (end === "send" && (kind === "ask" || text)) {
      const id = kind === "ask" ? "ask-send" : "save-send", can = Boolean(find(v, id).click);
      assert.equal(can, live.length > 0, `${where}: only an agent can get it`);
      if (can) {
        if (d.chance(0.5)) { v.selectedTarget = d.one(W.terminals).address; }
        await click(v, id);
        const sent = W.ran.filter(([, args]) => String(args[0]).endsWith("agent-send.mjs")).map(([, args]) => [args[4], args[5]]);
        assert.equal(sent.length, 1, where);
        const to = live.find((x) => x.address === sent[0][0]);
        assert.ok(to, `${where}: sent to ${sent[0][0]}`);
        if (kind === "ask") assert.ok(sent[0][1].includes(to.machine ? `/there/${to.address}.png` : picture) && sent[0][1].includes(picture) === !to.machine, `${where}: ${sent[0][1]} on ${to.machine}`);
        assert.ok(sent[0][1].includes(text), where);
        v.close();
        continue;
      }
    }
    v.close(); // the tab, the dialog or the app goes
    if (text) waits[kind].push(text);
  }
});

// A text of few different lines, so that many are equal, and one change in it that is not beside line `at`. `id` says which line each is.
function edited(d, at, size = 14) {
  let n = 0;
  const line = (text) => ({ text, id: n++ }), was = Array.from({ length: size }, () => line(d.one(["{", "}", "a", "b", "", `u${n}`])));
  const now = [...was], block = () => { const from = d.n(size), to = from + 1 + d.n(5); return was.slice(from, to).map((l) => line(l.text)); };
  const from = d.n(size + 1);
  let cut = d.chance(0.5) ? d.n(4) : 0;
  if (from <= at + 1 && from + cut >= at) cut = 0;
  if (from === at || from === at + 1) return { was, now };
  now.splice(from, cut, ...(d.chance(0.7) ? block() : []));
  return { was, now };
}

test("GW3: a draft or a note is on the line it was written for, or says that it lost its place, never on one that looks the same", () => {
  let found = 0, equal = 0, unique = 0;
  for (let seed = 1; seed <= 6000; seed++) {
    const d = dice(seed), at = d.n(14), { was, now } = edited(d, at), text = (list) => list.map((l) => l.text).join("\n"), where = `seed ${seed}, line ${at + 1} of ${JSON.stringify(text(was))} in ${JSON.stringify(text(now))}`;
    // A draft: both whole files are there.
    const { line } = review.follow(at + 1, text(was), text(now));
    if (line) { found++; assert.equal(now[line - 1].id, was[at].id, `a draft, ${where}: ${line}`); }
    else if (was.every((l) => now.filter((x) => x.text === l.text).length <= 1)) { unique++; assert.fail(`${where}: it is there once`); }
    // A note: the lines a file got, as they are now.
    const lines = (list) => review.anchors(diff.parse(`@@ -0,0 +1,${list.length} @@\n${list.map((l) => `+${l.text}\n`).join("")}`, true));
    const note = JSON.parse(JSON.stringify(lines(was).get(`new${at + 1}`))), to = review.relocate(note, lines(now));
    if (to) { equal++; assert.equal(now[to.line - 1].id, was[at].id, `a note, ${where}: ${to.line}`); }
  }
  assert.ok(found > 2000 && equal > 2000, `${found} drafts and ${equal} notes found their line`);
});

test("GW4: nothing in the code, a name or a note can steer the terminal that a prompt is typed into, and no letter is lost", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const d = dice(seed), odd = () => Array.from({ length: 1 + d.n(12) }, () => d.chance(0.4) ? String.fromCharCode(d.one([d.n(32), 127 + d.n(33)])) : d.one(["a", "é", "工", "😀", "[", "~", " ", "\u001b[201~", "\u00a0"])).join("");
    const clean = (s) => s.replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, ""), source = d.one([{ kind: "work" }, { kind: "branch", branch: `refs/heads/${odd()}`, base: `refs/remotes/${odd()}` }, { kind: "pr", provider: "gitlab", repo: odd(), number: 7 }, { kind: "commit", sha: odd() }, { kind: "stash", sha: odd() }, { kind: "compare", from: odd(), to: odd(), title: odd(), turn: { agent: odd(), terminal: odd() } }]);
    const notes = Array.from({ length: 1 + d.n(3) }, () => ({ line: 1 + d.n(9), note: { path: odd(), body: odd(), revision: odd().padEnd(12, "0"), anchor: { side: d.one(["old", "new"]), line: 1, text: odd() } } }));
    const prompt = review.formatReviewPrompt(source, odd(), notes, { root: odd(), structured: d.chance(0.5) }), where = `seed ${seed}, ${source.kind}: ${JSON.stringify(prompt)}`;
    for (const c of prompt) assert.ok(!/\p{Cc}/u.test(c) || c === "\n" || c === "\t", where);
    for (const { note } of notes) assert.ok(prompt.includes(clean(note.body)), where);
  }
});

test("GW5: each changed file is in the list once, is marked as viewed as long as it is what was looked at, and its notes are counted once for each change", posix, async () => {
  for (const seed of [5, 6]) {
    const d = dice(seed), r = repo(0), names = ["a.txt", "b [x].txt", "in/c.txt", "d.txt"], said = [], marked = new Map();
    const write = (name) => r.put(name, `${d.next()}\n`); // always one line in and one out
    for (const name of names) write(name);
    r.git("add", "-A"); r.commit("base"); r.git("switch", "-qc", "side"); write("d.txt"); r.git("add", "-A"); r.commit("side"); r.git("switch", "-q", "main"); write("d.txt"); r.git("add", "-A"); r.commit("main");
    if (seed === 6) assert.throws(() => r.git("merge", "side"));
    write("a.txt"); write("b [x].txt");
    spaces([r.root]);
    W.props = { tab: "t1" };
    const v = new GitDiff(), draw = async () => { for (let i = 0; i < 2; i++) { v.render(cx); await settle(); } };
    v.init({}, cx); v.render(cx);
    W.shared["git-diff.open"] = { tab: "t1", root: r.root, on: null, source: { kind: "work" }, at: Date.now() };
    await draw();
    let head = r.git("rev-parse", "HEAD"), notes = 0, counts = null;
    const of = (path) => v.all().find((f) => f.path === path), now = (path) => `${head} ${r.git("hash-object", "--", path)}`;
    for (let step = 0; step < (seed === 5 ? 40 : 16); step++) {
      const name = d.one(names), what = d.one(["open", "open", "mark", "mark", "write", "read", "commit", "note"]);
      said.push(`${what} ${name}`);
      const f = of(name);
      if (what === "open" && f) { v.select(f, cx); await draw(); }
      if (what === "mark" && f) {
        const list = find(v, "gd-files-vlist"), at = list.keys.find((k) => v._listRowByKey.get(k)?.file?.path === name);
        list.pickRight(at); await draw();
        // Its text is only known from when it is open: then it is this one.
        v.select(of(name), cx); await draw();
        if (marked.get(name) === now(name)) marked.delete(name); else marked.set(name, now(name));
      }
      if (what === "write") { write(name); v.lists(cx); await draw(); if (of(name)) { v.select(of(name), cx); await draw(); } }
      if (what === "read") { v.lists(cx); await draw(); }
      if (what === "commit" && seed === 5) {
        // The same change again, on another commit: nobody looked at that.
        const text = fs.readFileSync(path.join(r.root, name), "utf8");
        r.git("commit", "-q", "--allow-empty", "-m", "more"); r.put(name, text); head = r.git("rev-parse", "HEAD"); v.lists(cx); await draw();
      }
      if (what === "note") { notes++; const state = W.shared[v.notesKey]; W.shared[v.notesKey] = { ...state, notes: [...(state?.notes ?? []), { id: `n${step}`, path: name, body: "why", anchor: { side: "new", line: 1, text: fs.readFileSync(path.join(r.root, name), "utf8").trimEnd(), before: null, after: null } }] }; }
      const where = `seed ${seed}: ${said.join(", ")}`, changed = r.git("status", "--porcelain", "--no-renames", "-uall").split("\n").filter(Boolean);
      assert.equal(v.all().length, changed.length, `${where}: ${v.all().map((x) => x.path)} of ${changed}`);
      assert.deepEqual(sorted(v.all().filter((x) => v.isViewed(x)).map((x) => x.path)), sorted(names.filter((x) => of(x) && marked.get(x) === now(x))), where);
      v.render(cx);
      const was = [v._fileNoteCounts, v._lineNoteCounts];
      v.render(cx);
      assert.ok(v._fileNoteCounts === was[0] && v._lineNoteCounts === was[1], `${where}: counted again at a draw`);
      assert.equal([...was[0]?.values() ?? []].reduce((a, b) => a + b, 0), notes, where);
      counts = was;
    }
    assert.ok(counts);
    v.close();
  }
});

test("GW6: a title, a description or a comment for a pull request stays with it until it is sent, whatever is opened, closed or typed meanwhile", posix, async (t) => {
  const r = repo(1), real = W.exec;
  t.after(() => { W.exec = real; });
  r.git("remote", "add", "origin", "https://github.com/o/r.git");
  for (const seed of [7, 8]) {
    spaces([r.root]);
    const p = await panel(), f = p.ghForge, d = dice(seed), said = [], sent = [], forms = new Map(), comments = new Map();
    await read(p);
    let ctx, at = 1, meanwhile = null;
    const go = (branch) => { ctx = { root: r.root, on: null, branch, remotes: p.forgeRemotes, writer: () => p.activeWriter(), openDiff() {}, onGitChanged() {} }; }, view = { render: (cx) => f.render(W.theme ?? new Proxy({}, { get: () => "#808080" }), ctx, true, cx) };
    // Only git is real: what would reach GitHub is kept, and answered.
    W.exec = async (cmd, args, o) => {
      if (cmd === "git") return real(cmd, args, o);
      const text = args.join("\u0001");
      if (/pr\u0001comment/.test(text)) { sent.push(text); await meanwhile?.(); }
      return { code: 0, stdout: /pr\u0001list/.test(text) ? "[]" : "https://github.com/o/r/pull/1", stderr: "" };
    };
    go("one"); view.render(cx); await settle();
    const show = (n) => { at = n; f.creating = false; f.items = [1, 2].map((k) => ({ key: `github:${k}`, number: k, title: "PR", state: "open", author: "a", repo: "o/r", updatedAt: "2026-01-01T00:00:00Z" })); f.selectedKey = `github:${n}`; f.detail = { ...f.items[n - 1], body: "", files: [], discussions: [] }; view.render(cx); };
    const comment = (text) => { f.commentInput.type(text); comments.set(at, text); };
    for (let i = 0; i < 40; i++) {
      const what = d.one(["open", "open", "write", "close", "branch", "pull", "comment", "comment", "send", "send", "send"]), where = `seed ${seed}: ${said.join(", ")}`;
      said.push(what);
      if (what === "branch") { go(d.one(["one", "two"])); f.creating = false; }
      else if (what === "close") f.creating = false;
      else if (what === "open" || what === "write") {
        f.openCreate(ctx); view.render(cx);
        const was = forms.get(ctx.branch) ?? [ctx.branch, ""];
        assert.deepEqual([f.form.title.value(), f.form.body.value()], was, where);
        if (what === "write") { const now = [d.chance(0.5) ? `title ${i}` : was[0], `text ${i}`]; f.form.title.type(now[0]); f.form.body.type(now[1]); forms.set(ctx.branch, now); }
      } else {
        show(what === "pull" ? 1 + d.n(2) : at);
        assert.equal(f.commentInput.value(), comments.get(at) ?? "", where);
        if (what === "comment") comment(`comment ${i}`);
        else if (what === "send") {
          if (!comments.get(at)) comment(`comment ${i}`);
          const text = comments.get(at), to = at, act = d.one(["none", "type", "go", "both"]);
          said.push(`${act} meanwhile`);
          meanwhile = () => { meanwhile = null; if (act === "go" || act === "both") show(3 - at); if (act === "type" || act === "both") comment(`meanwhile ${i}`); };
          await click(view, `fg-send-cm-github:${at}`); await settle();
          assert.ok(sent.at(-1).includes(text), where);
          if (comments.get(to) === text) comments.set(to, "");
          show(at);
          assert.equal(f.commentInput.value(), comments.get(at) ?? "", `${where}, ${act}`);
        }
      }
    }
    await settle(); p.close();
  }
});

test("GW7: when a review of what shows was sent, it counts as seen, and one of another version or another pull request does not", posix, async () => {
  const d = dice(9), v = new GitDiff(), folder = path.join(W.home, "data/git-panel/pr-review");
  v.init({}, cx); fs.mkdirSync(folder, { recursive: true });
  for (let i = 0; i < 60; i++) {
    const oid = () => d.one(["a", "b"]).repeat(40), pr = { provider: d.one(["github", "gitlab"]), repo: d.one(["o/r", "O/工"]), number: 1 + d.n(2) }, other = d.chance(0.3), of = other ? { ...pr, number: 9 } : pr, now = { tip: oid(), fork: oid() }, seen = d.chance(0.8) ? { tip: oid(), fork: oid() } : null;
    v.req = { root: "/r", on: null, source: { kind: "pr", ...pr } }; v.range = { ...now, checkpoint: null, notice: "" }; v.pull = { threads: [], sent: [], viewed: {} }; v.reviewKey = store.reviewKey(pr);
    fs.writeFileSync(path.join(folder, `${store.prId(pr)}.json`), JSON.stringify({ threads: [{ id: `t${i}` }], sent: [], viewed: {} }));
    W.shared = { [store.reviewKey(pr)]: { checkpoint: seen }, [store.READ_AGAIN]: { id: store.prId(of), at: 1000 + i } };
    v.readAgain(cx); await settle();
    const counts = !other && seen?.tip === now.tip && seen.fork === now.fork, where = `seed 9, round ${i}: ${JSON.stringify({ now, seen, other })}`;
    assert.deepEqual([v.range.checkpoint, v.range.notice === review.SEEN, v.pull.threads.length], [counts ? seen : null, counts, other ? 0 : 1], where);
  }
  v.req = null; v.range = null; v.pull = null; v.close();
});
