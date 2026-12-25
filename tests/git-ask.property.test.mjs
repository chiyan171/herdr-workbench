// The commit message a program writes: which programs there are, how one is started, and what it is told of the change.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { dice, gitEnv, posix, repo, sorted, spaces, tmp, W } from "./git-local-harness.mjs";

const { discoverWriters, gather, prompt, write } = await import("../overlay/mods/git-panel/write.js");
const TOOLS = ["claude", "codex", "agy", "pi", "opencode", "gemini"];
// Runs `body` with other variables, in which undefined is one that is not set.
async function within(vars, body) {
  const was = { ...gitEnv };
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete gitEnv[k]; else gitEnv[k] = v;
  try { return await body(); } finally { for (const k of Object.keys(vars)) if (k in was) gitEnv[k] = was[k]; else delete gitEnv[k]; }
}

test("GA1: the program is told every line that will be committed and no other, whatever is set on the machine it is read on", posix, async () => {
  for (let seed = 1; seed <= 12; seed++) {
    const d = dice(seed), r = repo(d.n(3)), on = d.one([null, "box", "box"]), head = r.git("log", "--all", "--oneline") !== "", staged = d.chance(0.5), fresh = [], told = [], kept = [];
    spaces([r.root, on]);
    const line = (list) => { const text = `l${told.length + kept.length}-${d.n(1e9)}`; list.push(text); return `${text}\n`; };
    for (let i = 0; i < 1 + d.n(4); i++) {
      const name = `${d.one(["in/", "a b ", "工作/", "-"])}${i}.txt`, kind = i || !staged ? d.one(staged ? ["staged", "both", "new", "edit"] : ["new", "edit"]) : "staged";
      if (kind === "edit" && head) { r.put(d.one(["base.txt", "in/side.txt"]), [line(staged ? kept : told), ...(staged ? kept : told).map((l) => `${l}\n`)].join("")); continue; }
      r.put(name, line(staged && kind === "new" ? kept : told));
      if (kind === "new" || !staged) { fresh.push(name); continue; }
      r.git("add", "--", name);
      if (kind === "both") fs.appendFileSync(path.join(r.root, name), line(kept));
    }
    const vars = { TMPDIR: d.one([undefined, "/no/such folder", tmp]), LANG: d.one([undefined, "C", "zh_CN.UTF-8"]) }, where = `seed ${seed}: ${on ?? "here"}, ${staged ? "what is staged" : "all"}, ${head ? "" : "no commit yet, "}${JSON.stringify(vars)}`;
    const change = await within(vars, () => gather({ root: r.root, on, staged, head, fresh, read: (file) => fs.promises.readFile(file, "utf8") }));
    assert.equal(change.error, undefined, where);
    const text = prompt({ ...change, branch: "main" });
    assert.deepEqual(told.filter((l) => !text.includes(l)), [], `${where}: not told`);
    assert.deepEqual(staged ? kept.filter((l) => text.includes(l)) : [], [], `${where}: told, and not committed`);
  }
});

test("GA2: every program a terminal would find is offered, also when Herdr was not started from one, and gets what it is told to the letter", posix, async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const d = dice(seed), home = path.join(tmp, `home ${seed}`), nvm = d.chance(0.5) ? path.join(home, "my nvm") : undefined, version = `${18 + d.n(8)}.${d.n(9)}.0`, own = path.join(home, "own bin");
    const places = { inherited: own, local: path.join(home, ".local/bin"), bun: path.join(home, ".bun/bin"), cargo: path.join(home, ".cargo/bin"), nvm: path.join(nvm ?? path.join(home, ".nvm"), "versions/node", `v${version}`, "bin") };
    const put = (dir, name, text) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 }); };
    put(places.nvm, "node", "#!/bin/sh\n");
    put(path.join(nvm ?? path.join(home, ".nvm"), "alias"), "default", `${d.one(["", "v"])}${version}\n`);
    const there = new Map();
    for (const tool of TOOLS) for (const [name, dir] of Object.entries(places)) if (d.chance(0.25)) { put(dir, tool, `#!/bin/sh\nprintf '%s\\0' "$@" > '${home}/said'\necho 'feat: x'\n`); (there.get(tool) ?? there.set(tool, []).get(tool)).push(name); }
    if (!there.size) { put(own, "pi", `#!/bin/sh\nprintf '%s\\0' "$@" > '${home}/said'\necho 'feat: x'\n`); there.set("pi", ["inherited"]); }
    spaces(["/", null]); W.home = home; W.programs = ["sh", "/bin/sh"];
    const text = Array.from({ length: 1 + d.n(12) }, () => d.one(["$(touch x)", "`id`", "'", '"', "\\", "\n", "$HOME", "工作", " ", "-n", "%s", "!", "a"])).join("") + ".", where = `seed ${seed}: ${JSON.stringify(Object.fromEntries(there))}, ${JSON.stringify(text)}`;
    await within({ HOME: home, NVM_DIR: nvm, PATH: `${own}:/usr/bin:/bin` }, async () => {
      const { writers: offered } = await discoverWriters({ homeDir: home });
      // What is on this very computer in the folders every Mac has is offered too.
      const real = TOOLS.filter((t) => ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].some((dir) => fs.existsSync(path.join(dir, t))));
      assert.deepEqual(sorted(new Set(offered.map((w) => w.tool))), sorted(new Set([...there.keys(), ...real])), where);
      for (const tool of there.keys()) {
        fs.rmSync(path.join(home, "said"), { force: true });
        assert.deepEqual(await write(offered.find((w) => w.tool === tool), text), { message: "feat: x" }, `${where}: ${tool}`);
        assert.ok(fs.readFileSync(path.join(home, "said"), "utf8").split("\0").includes(text), `${where}: ${tool} was told ${fs.readFileSync(path.join(home, "said"), "utf8")}`);
      }
    });
    W.home = tmp;
  }
});

test("GA3: on Windows a program is found and started without a shell, and is never given more than Windows starts", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const d = dice(seed), there = TOOLS.filter(() => d.chance(0.5)), ran = [], home = `C:\\Users\\me ${seed}`;
    if (!there.length) there.push("gemini");
    spaces(["/", null]); W.platform = "windows"; W.home = home;
    W.answer = (cmd, args) => { ran.push([cmd, ...args]); return cmd === "where.exe" ? { code: there.includes(args[0]) ? 0 : 1, stdout: `C:\\bin\\${args[0]}.exe\r\n`, stderr: "" } : there.includes(cmd) ? { code: 0, stdout: "feat: x\r\n", stderr: "" } : null; };
    try {
      const { writers: offered } = await discoverWriters({ homeDir: home }), where = `seed ${seed}: ${there}`;
      assert.deepEqual(sorted(new Set(offered.map((w) => w.tool))), sorted(there), where);
      const much = (most) => { const some = d.one(['"', "\\", 'say "x"; ', "工", "plain text ", "\n"]); return some.repeat(d.n(most) / some.length); };
      const text = prompt({ stat: much(20000), diff: much(90000), added: much(20000), earlier: Array.from({ length: d.n(13) }, () => much(900)), branch: "main" });
      ran.length = 0;
      assert.deepEqual(await write(d.one(offered), text), { message: "feat: x" }, where);
      const [line] = ran;
      assert.ok(line.includes(text), `${where}: told in other words`);
      // Each argument is in quotes, and a quote or a backslash in it can take two places.
      const size = line.reduce((n, a) => n + a.length + (a.match(/["\\]/g) ?? []).length + 3, 0);
      assert.ok(size <= 32767, `${where}: ${size} characters for one program`);
      assert.match(text, /<\/diff>/, where);
    } finally { W.platform = "macos"; W.home = tmp; W.answer = null; }
  }
});
