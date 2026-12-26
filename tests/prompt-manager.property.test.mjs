import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import {
  applyPromptUsageBump,
  buildPromptNavModel,
  buildPromptPlan,
  computePromptLayout,
  extractVariables,
  findPromptMatchSnippet,
  formatExportMarkdown,
  inferLang,
  isRowMenuBadgeHit,
  mergeImportedStore,
  mergeUndoState,
  nextPromptId,
  normalizePrompt,
  normalizeSearchText,
  normalizeStore,
  parseImportMarkdown,
  preparePrompts,
  promptBodyMarkdown,
  renderPromptTemplate,
  slugifyCategoryId,
  toggleBatchKey,
  tokenizeSearchQuery,
} from "../overlay/mods/prompt-manager/core.js";
import {
  exportJsonFile,
  exportMarkdownFile,
  importFile,
  importJsonFile,
  importMarkdownFile,
  loadOrSeedStore,
  saveStoreAtomic,
} from "../overlay/mods/prompt-manager/store.mjs";
import { buildRefRows } from "../overlay/mods/git-panel/refs-tree.js";
import { TOOL_SPEC, decideToolAction } from "../overlay/mods/tabs-names/tab-tools.js";
import { mulberry32 } from "./fuzz-rng.mjs";

test("PM1: extractVariables & renderPromptTemplate handle {{var}}, 【var】, dedupe, and partial fill", () => {
  const tpl = "分析 {{repo}} 中的 【模块名称】，对比 {{repo}} 与 【目标方案】，保留 {{未填项}}。";
  assert.deepEqual(extractVariables(tpl), ["repo", "模块名称", "目标方案", "未填项"]);
  const out = renderPromptTemplate(tpl, { repo: "herdr-workbench", 模块名称: "prompt-manager", 目标方案: "三栏工作台" });
  assert.equal(out, "分析 herdr-workbench 中的 prompt-manager，对比 herdr-workbench 与 三栏工作台，保留 {{未填项}}。");
  assert.deepEqual(extractVariables("no placeholders {{}} 【】 {{a\nb}}"), []);
});

test("PM2: O(N) preparePrompts & buildPromptPlan filter, sort, facet, and meet <15ms budget on 1500 prompts", () => {
  const rng = mulberry32(20261209);
  const cats = ["alignment", "architecture", "debug-review", "governance", "writing", "general"];
  const prompts = [];
  for (let i = 1; i <= 1500; i++) {
    prompts.push({
      id: `P-${String(i).padStart(2, "0")}`,
      title: `Prompt Title ${i} ${i % 17 === 0 ? "性能重写" : "日常评审"}`,
      category: cats[Math.floor(rng() * cats.length)],
      prompt: `Do task ${i} on {{target}} with rigor.`,
      tags: i % 5 === 0 ? ["高频", "核心"] : ["日常"],
      pinned: i <= 3,
      archived: i > 1450,
      use_count: Math.floor(rng() * 20),
    });
  }
  const store = normalizeStore({ prompts });
  const prepared = preparePrompts(store);
  const t0 = performance.now();
  const plan = buildPromptPlan(prepared, { scope: "all", query: "性能重写", sortBy: "smart" });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 15, `buildPromptPlan on 1500 items took ${elapsed.toFixed(2)}ms`);
  assert.equal(plan.stats.total, 1450);
  assert.equal(plan.stats.archivedTotal, 50);
  assert.ok(plan.items.length > 0 && plan.items.every((p) => p.title.includes("性能重写") && !p.archived));

  const multi = buildPromptPlan(prepared, { query: "性能重写 Title", sortBy: "smart" });
  assert.deepEqual(multi.items, plan.items);
  assert.deepEqual(buildPromptPlan(prepared, { query: "性能重写", sortBy: "smart" }).items, plan.items);
  const archPlan = buildPromptPlan(prepared, { scope: "archived" });
  assert.equal(archPlan.items.length, 50);
});

test("PM3: computePromptLayout responsive 3-pane / 2-pane / narrow invariants & badge hit math", () => {
  const narrow = computePromptLayout(368);
  assert.equal(narrow.isWide, false);
  assert.equal(narrow.isThreePane, false);

  const mid = computePromptLayout(720);
  assert.equal(mid.isWide, true);
  assert.equal(mid.isThreePane, false);

  const wide = computePromptLayout(1440, 260, 480);
  assert.equal(wide.isWide, true);
  assert.equal(wide.isThreePane, true);
  assert.equal(wide.leftWidth, 260);
  assert.equal(wide.detailWidth, 480);

  assert.equal(isRowMenuBadgeHit(400, 380, 1), true);
  assert.equal(isRowMenuBadgeHit(400, 120, 1), false);
});

test("PM4: mergeImportedStore is idempotent, dedupes variants, preserves local pins/use_count, and nextPromptId is monotonic", () => {
  const local = normalizeStore({
    prompts: [{ id: "P-01", title: "100x 重写", category: "architecture", prompt: "主正文", pinned: true, use_count: 9, variants: [{ label: "中文版", lang: "zh", text: "主正文" }] }],
    nextPromptNum: 2,
  });
  const incoming = normalizeStore({
    prompts: [
      { id: "P-01", title: "100x 重写", category: "architecture", prompt: "主正文", pinned: false, use_count: 0, variants: [{ label: "English · Pro", lang: "en", text: "Make this 100x faster." }] },
      { id: "P-02", title: "新条目", category: "writing", prompt: "写出结构化方案" },
    ],
    nextPromptNum: 3,
  });
  const m1 = mergeImportedStore(local, incoming);
  assert.equal(m1.added, 1);
  assert.equal(m1.updated, 1);
  const p1 = m1.store.prompts.find((p) => p.id === "P-01");
  assert.equal(p1.pinned, true, "must preserve local pinned");
  assert.equal(p1.use_count, 9, "must preserve local use_count");
  assert.equal(p1.variants.length, 2, "must merge new variant");
  const m2 = mergeImportedStore(m1.store, incoming);
  assert.equal(m2.added, 0);
  assert.equal(m2.updated, 0);
  assert.equal(nextPromptId(m2.store, "prompt").id, "P-03");
});

test("PM5: mergeUndoState accumulates sequential deletes and resets on kind switch", () => {
  let u = mergeUndoState(null, { kind: "delete", items: [{ id: "P-01" }], label: "已删除 1 条 Prompt" });
  u = mergeUndoState(u, { kind: "delete", items: [{ id: "P-02" }], label: "已删除 1 条 Prompt" });
  assert.equal(u.items.length, 2);
  assert.equal(u.label, "已删除 2 条 Prompt");
  const sw = mergeUndoState(u, { kind: "archive", items: [{ id: "P-03" }], label: "已归档 1 条 Prompt" });
  assert.equal(sw.kind, "archive");
  assert.equal(sw.items.length, 1);
});

test("PM6: Isolated E2E store.mjs boots cleanly on empty machine, saves atomically with .bak, exports/imports JSON & MD with tombstones", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm-e2e-"));
  const storePath = path.join(tmp, "prompts.json");
  const jsonPath = path.join(tmp, "export.json");
  const mdPath = path.join(tmp, "export.md");
  try {
    const seeded = await loadOrSeedStore({ storePath, seedStarter: false });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.autoImported, null);
    assert.equal(fs.existsSync(storePath), true);

    seeded.store.categories.push({ id: "custom-ops", label: "运维场景", description: "服务器与部署" });
    seeded.store.prompts.push({
      id: "P-01", title: "测试 Prompt", category: "custom-ops", prompt: "检查 {{host}}",
      when_to_use: "上线前", tags: ["ops"], pinned: true,
    });
    const saved1 = saveStoreAtomic(storePath, seeded.store);
    assert.equal(fs.existsSync(`${storePath}.bak`), true);

    const outJson = exportJsonFile(saved1, jsonPath);
    assert.equal(outJson, jsonPath);
    const incomingPayload = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    incomingPayload.prompts.push({
      id: "P-02", title: "新增条目", category: "custom-ops", prompt: "跑全量检查",
    });
    fs.writeFileSync(jsonPath, JSON.stringify(incomingPayload, null, 2), "utf8");

    const imported = await importJsonFile({ storePath, inPath: jsonPath });
    assert.equal(imported.ok, true);
    assert.equal(imported.added, 1);
    assert.equal(imported.store.prompts.find((p) => p.id === "P-01")?.pinned, true);

    const outMd = exportMarkdownFile(imported.store, mdPath);
    assert.equal(outMd, mdPath);
    const mdText = fs.readFileSync(mdPath, "utf8");
    assert.ok(mdText.includes("测试 Prompt") && mdText.includes("新增条目"));
    assert.ok(formatExportMarkdown(imported.store).includes("运维场景"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PM7: Unified 5-pillar contracts (prompt-manager Zero-CLS/paste, tab-tools prompts, Git sidebar composite scopes)", () => {
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes('id("pm-d-scroll")'));
  assert.ok(pmSrc.includes("overlayClickGuardUntil") && pmSrc.includes("guardOverlay(cx)"));
  assert.ok(pmSrc.includes('run("terminal.paste")'), "pasteToTerminal must use native terminal.paste without auto-Enter");

  // Unified tab-tools TOOL_SPEC includes prompts
  assert.equal(TOOL_SPEC.prompts?.mod, "prompt-manager");
  const dec = decideToolAction({
    kind: "prompts",
    space: { id: "sp1", tabs: [{ id: "tb1", active: true, name: "zsh" }] },
    selectedTabId: "tb1",
    panesByTab: new Map(),
    allPanes: [],
    focus: null,
    fileTabs: {},
    toolTabs: {},
  });
  assert.equal(dec.action, "create");
  assert.equal(dec.mod, "prompt-manager");
  assert.equal(dec.props.standalone, true);

  // Git sidebar composite ref scopes
  const sample = {
    heads: [{ name: "main", sha: "1", time: 1 }],
    remotes: [{ name: "origin/main", remote: "origin", branch: "main", sha: "1", time: 1 }],
    remoteNames: ["origin"],
    tags: [{ name: "v1.0", sha: "1", time: 1 }],
    stashes: [{ ref: "stash@{0}", index: 0, sha: "2", subject: "wip", time: 1 }],
    worktrees: [{ path: "/tmp/wt", branch: "feat", sha: "1", isCurrent: false }],
  };
  const br = buildRefRows({ ...sample, scope: "branches" });
  assert.ok(br.rows.some((r) => r.type === "head") && br.rows.some((r) => r.type === "worktree"));
  assert.equal(br.rows.some((r) => r.type === "tag" || r.type === "stash"), false);
  const ts = buildRefRows({ ...sample, scope: "tags-stashes" });
  assert.ok(ts.rows.some((r) => r.type === "tag") && ts.rows.some((r) => r.type === "stash"));
  assert.equal(ts.rows.some((r) => r.type === "head" || r.type === "remote"), false);

  // Git panel narrow AND wide-sidebar headers both provide ↗ 宽屏 when !this.standalone
  const gpSrc = fs.readFileSync(new URL("../overlay/mods/git-panel/main.js", import.meta.url), "utf8");
  assert.ok(gpSrc.includes('id("git-open-tab")'), "Git sidebar must provide ↗ 宽屏 button");
  assert.ok(gpSrc.includes('run("tabs-names.open-git-tab")'), "Git ↗ 宽屏 button must invoke tabs-names.open-git-tab");
  const headStart = gpSrc.indexOf("head(t, lay");
  const headEnd = gpSrc.indexOf("\n  // One of the folder's repositories", headStart);
  assert.ok(headStart > 0 && headEnd > headStart, "Git head() block must exist");
  const headSrc = gpSrc.slice(headStart, headEnd);
  const splitToken = "if (!showWorkColumn) {";
  const splitIdx = headSrc.indexOf(splitToken);
  assert.ok(splitIdx > 0, "Git head() must branch on !showWorkColumn");
  const wideReturnIdx = headSrc.indexOf("\n    return v_flex()", splitIdx);
  assert.ok(wideReturnIdx > splitIdx, "Git head() must have a wide showWorkColumn return block");
  const narrowBranch = headSrc.slice(splitIdx, wideReturnIdx);
  const wideBranch = headSrc.slice(wideReturnIdx);
  assert.ok(narrowBranch.includes(".when(!this.isStandaloneNow()") && narrowBranch.includes("wideTabBtn("), "Git narrow sidebar header must render wideTabBtn gated by !this.isStandaloneNow()");
  assert.ok(wideBranch.includes(".when(!this.isStandaloneNow()") && wideBranch.includes("wideTabBtn("), "Git wide sidebar header must also render wideTabBtn gated by !this.isStandaloneNow()");
  assert.ok(gpSrc.includes('sbTab("work", "更改"'), "Git sidebar must provide 更改 tab");
  assert.ok(gpSrc.includes('sbTab("graph", "泳道")'), "Git sidebar must provide 泳道 tab");
  assert.ok(gpSrc.includes('sbTab("branches", "分支"'), "Git sidebar must provide 分支 tab");
  assert.ok(/sbTab\("tags-stashes",[^)]*"标签·贮藏"/.test(gpSrc), "Git sidebar must provide 标签·贮藏 tab");
});

test("PM8: Real CLI store.mjs save --in <tmpFile> persists archive/pin/edit/categories/trash atomically and cleans up temp file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm-cli-"));
  const storePath = path.join(tmp, "prompts.json");
  const scriptPath = fileURLToPath(new URL("../overlay/mods/prompt-manager/store.mjs", import.meta.url));
  try {
    const initial = normalizeStore({
      prompts: [
        { id: "P-01", title: "初始条目", category: "alignment", prompt: "请分析 {{repo}}", tags: ["core"] },
        { id: "P-02", title: "待归档条目", category: "debug-review", prompt: "排查 【模块】 根因", tags: ["bug"] },
      ],
    });
    saveStoreAtomic(storePath, initial);

    // Simulate Herdr writeTextFile(tmpIn, payload, null) + exec(node, [store.mjs, "save", "--store", storePath, "--in", tmpIn])
    const modified = structuredClone(initial);
    modified.prompts[0].pinned = true;
    modified.prompts[0].use_count = 4;
    modified.prompts[1].archived = true;
    modified.categories.push({ id: "sec-audit", label: "安全审计", description: "渗透与防泄密" });
    modified.trash.push(normalizePrompt({ id: "P-99", title: "回收站条目", category: "general", prompt: "deleted" }));

    const tmpIn = path.join(tmp, ".save-1.tmp");
    fs.writeFileSync(tmpIn, JSON.stringify(modified), "utf8");
    const out = execFileSync(process.execPath, ["--no-warnings", scriptPath, "save", "--store", storePath, "--in", tmpIn], { encoding: "utf8" });
    const res = JSON.parse(out);
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(tmpIn), false, "save --in must clean up temp file after reading");
    assert.equal(fs.existsSync(`${storePath}.bak`), true, "atomic save must preserve .bak");

    // Reload via CLI load and verify every field survived on disk
    const loadedOut = execFileSync(process.execPath, ["--no-warnings", scriptPath, "load", "--store", storePath], { encoding: "utf8" });
    const loaded = JSON.parse(loadedOut);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.store.prompts.find((p) => p.id === "P-01")?.pinned, true);
    assert.equal(loaded.store.prompts.find((p) => p.id === "P-01")?.use_count, 4);
    assert.equal(loaded.store.prompts.find((p) => p.id === "P-02")?.archived, true);
    assert.ok(loaded.store.categories.some((c) => c.id === "sec-audit"));
    assert.equal(loaded.store.trash.length, 1);

    // Corrupted --in must fail cleanly without clobbering existing prompts.json
    const badIn = path.join(tmp, ".save-bad.tmp");
    fs.writeFileSync(badIn, "{broken json", "utf8");
    assert.throws(() => {
      execFileSync(process.execPath, ["--no-warnings", scriptPath, "save", "--store", storePath, "--in", badIn], { encoding: "utf8" });
    });
    assert.equal(fs.existsSync(badIn), false, "failed save --in must still unlink temp file");
    const stillIntact = JSON.parse(fs.readFileSync(storePath, "utf8"));
    assert.equal(stillIntact.prompts.find((p) => p.id === "P-02")?.archived, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PM9: Complete Prompt lifecycle (create/edit/pin/archive/unarchive/delete/undo/usage-sort) invariants", () => {
  let store = normalizeStore({
    prompts: [
      { id: "P-01", title: "架构评审", category: "architecture", prompt: "评审 {{service}}", tags: ["arch"] },
      { id: "M-01", title: "先证据后结论", kind: "principle", category: "governance", prompt: "永远以源码与实测为准", tags: ["mindset"] },
    ],
  });

  // 1. Create new Prompt with bilingual variant
  const alloc = nextPromptId(store, "prompt");
  assert.equal(alloc.id, "P-02");
  const variants = [{ label: "English · Pro", lang: "en", text: "Audit {{repo}} thoroughly." }];
  store.prompts.unshift(normalizePrompt({
    id: alloc.id,
    kind: "prompt",
    title: "深度体检",
    category: "debug-review",
    prompt: "请对 {{repo}} 做全面体检",
    variants,
    lang: inferLang("请对 {{repo}} 做全面体检", variants),
    tags: ["review", "qa"],
  }));
  store = normalizeStore(store);
  assert.equal(store.prompts.find((p) => p.id === "P-02")?.lang, "bilingual");

  // 2. Pin & Archive P-02, verify scope="archived" shows it even if user previously had another category
  store.prompts.find((p) => p.id === "P-02").archived = true;
  let prep = preparePrompts(store);
  let activePlan = buildPromptPlan(prep, { scope: "all" });
  let archPlan = buildPromptPlan(prep, { scope: "archived", categoryId: "__ALL__" });
  assert.equal(activePlan.stats.total, 2);
  assert.equal(activePlan.stats.archivedTotal, 1);
  assert.deepEqual(archPlan.items.map((p) => p.id), ["P-02"]);

  // 3. Unarchive P-02 -> returns to active list, archivedTotal drops to 0
  store.prompts.find((p) => p.id === "P-02").archived = false;
  prep = preparePrompts(store);
  assert.equal(buildPromptPlan(prep, { scope: "archived" }).items.length, 0);
  assert.equal(buildPromptPlan(prep, { scope: "all" }).stats.total, 3);

  // 4. Delete P-01 to trash -> Undo restores it losslessly
  const snap = { ...store.prompts.find((p) => p.id === "P-01") };
  store.prompts = store.prompts.filter((p) => p.id !== "P-01");
  store.trash.push(snap);
  let undo = mergeUndoState(null, { kind: "delete", items: [snap], label: "已删除 1 条 Prompt" });
  assert.equal(store.prompts.length, 2);
  store.prompts = [...undo.items, ...store.prompts];
  store.trash = store.trash.filter((t) => t.id !== "P-01");
  assert.equal(store.prompts.length, 3);

  // 5. Usage bump + sortBy="used"
  store.prompts.find((p) => p.id === "M-01").use_count = 12;
  store.prompts.find((p) => p.id === "M-01").last_used_at = Date.now();
  prep = preparePrompts(store);
  const usedPlan = buildPromptPlan(prep, { scope: "all", sortBy: "used" });
  assert.equal(usedPlan.items[0].id, "M-01");
  const recentPlan = buildPromptPlan(prep, { scope: "recent" });
  assert.deepEqual(recentPlan.items.map((p) => p.id), ["M-01"]);
});

test("PM10: Category CRUD, duplicate slug disambiguation, batch-move, and safe delete migration to general", () => {
  const existing = new Set(["alignment", "general"]);
  const id1 = slugifyCategoryId("产品分析", existing);
  existing.add(id1);
  const id2 = slugifyCategoryId("产品分析", existing);
  assert.notEqual(id1, id2);
  assert.notEqual(id1, "__ALL__");

  let store = normalizeStore({
    categories: [
      { id: "general", label: "通用场景", description: "" },
      { id: id1, label: "产品分析", description: "需求与数据" },
    ],
    prompts: [
      { id: "P-01", title: "A", category: id1, prompt: "body A" },
      { id: "P-02", title: "B", category: "general", prompt: "body B" },
    ],
  });

  // Batch select & move P-02 into id1
  let sel = toggleBatchKey(new Set(), "P-02");
  assert.equal(sel.has("P-02"), true);
  for (const raw of store.prompts) if (sel.has(raw.id)) raw.category = id1;
  assert.equal(store.prompts.filter((p) => p.category === id1).length, 2);

  // Delete category id1 -> migrates all prompts safely to general without losing any prompt
  for (const raw of store.prompts) if (raw.category === id1) raw.category = "general";
  store.categories = store.categories.filter((c) => c.id !== id1);
  store = normalizeStore(store);
  assert.equal(store.prompts.length, 2);
  assert.ok(store.prompts.every((p) => p.category === "general"));
});

test("PM11: Adversarial 500-trial property test on archive isolation, filter totals, and template rendering", () => {
  const rng = mulberry32(0x50e301);
  const cats = ["alignment", "architecture", "debug-review", "governance", "writing", "general"];
  const scopes = ["all", "recent", "archived"];
  const prompts = [];
  for (let i = 1; i <= 80; i++) {
    prompts.push({
      id: i % 6 === 0 ? `M-${String(i).padStart(2, "0")}` : `P-${String(i).padStart(2, "0")}`,
      kind: i % 6 === 0 ? "principle" : "prompt",
      title: `Item ${i} ${i % 4 === 0 ? "归档测试" : "常规"}`,
      category: cats[i % cats.length],
      prompt: `Run {{task_${i % 5}}} on 【env_${i % 3}】`,
      tags: i % 3 === 0 ? ["t1", "t2"] : ["t3"],
      pinned: i % 7 === 0,
      archived: false,
      use_count: i % 5,
    });
  }
  const store = normalizeStore({ prompts });

  for (let trial = 0; trial < 500; trial++) {
    // Randomly toggle archive/pin on a prompt
    const idx = Math.floor(rng() * store.prompts.length);
    if (rng() < 0.5) store.prompts[idx].archived = !store.prompts[idx].archived;
    else store.prompts[idx].pinned = !store.prompts[idx].pinned;

    const prep = preparePrompts(store);
    const scope = scopes[Math.floor(rng() * scopes.length)];
    const plan = buildPromptPlan(prep, { scope });

    assert.equal(plan.stats.total + plan.stats.archivedTotal, store.prompts.length, "active + archived must equal total prompts");
    if (scope === "archived") {
      assert.equal(plan.items.length, plan.stats.archivedTotal);
      assert.ok(plan.items.every((p) => p.archived === true), "archived scope must only contain archived items");
    } else if (scope === "recent") {
      assert.equal(plan.items.length, plan.stats.recentTotal);
      assert.ok(plan.items.every((p) => p.use_count > 0 || p.last_used_at > 0), "recent scope must only contain used items");
    } else {
      assert.ok(plan.items.every((p) => p.archived === false), `scope=${scope} must never leak archived items`);
    }
    if (plan.items.length > 0) {
      const sample = plan.items[0];
      const vars = extractVariables(sample.prompt);
      const rendered = renderPromptTemplate(sample.prompt, { [vars[0]]: "VAL" });
      assert.ok(rendered.includes("VAL") && rendered.includes(`【${vars[1]}】`), "partial fill must preserve unfilled placeholders");
    }
  }
});

test("PM12: Host-contract invariants for prompt-manager/main.js (no exec stdin, writeTextFile+--in, narrow archive badge & reset, rollback clears undoBanner, cross-instance rev sync)", () => {
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.equal(/\bexec\s*\([\s\S]{0,240}?\bstdin\s*:/.test(pmSrc), false, "main.js must NEVER pass unsupported stdin option to herdr.exec()");
  assert.ok(pmSrc.includes("writeTextFile(") && pmSrc.includes('"--in"'), "persistStoreSilent must use writeTextFile + --in temp-file handoff");
  assert.ok(pmSrc.includes("switchScope("), "narrow & wide scope switches must share switchScope() clearing categoryId/tagFilter");
  assert.ok(pmSrc.includes("buildPromptNavModel("), "narrow & wide navigation must share single-source-of-truth buildPromptNavModel()");
  assert.equal(pmSrc.includes("全部分类"), false, "narrow bar must not duplicate 全部 with 全部分类");
  assert.equal(pmSrc.includes('pm-n-pin'), false, "redundant pinned tab must stay removed");
  assert.equal(pmSrc.includes('pm-n-pr'), false, "redundant principles tab must stay removed");
  assert.ok(pmSrc.includes('setShared("prompt-manager.rev"'), "mutations must broadcast rev for sidebar <-> wide tab sync");
  assert.ok(pmSrc.includes("this.undoBanner = null;") && pmSrc.includes("this.takeBack.run()"), "save rollback must clear undoBanner");
  assert.equal(pmSrc.includes("ensureVarInput"), false, "main.js must NEVER lazily create InputState during render()");
  assert.ok(pmSrc.includes("this.varSlotInputs") && pmSrc.includes("syncVarSlots("), "variable fill-in inputs must use pre-allocated pool created in init()");
});

test("PM13: JSON import hydrates principle body/notes and preserves local archived state", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm-principle-"));
  const jsonPath = path.join(tmp, "incoming.json");
  const storePath = path.join(tmp, "prompts.json");
  try {
    fs.writeFileSync(jsonPath, JSON.stringify({
      prompts: [
        {
          id: "M-01",
          kind: "principle",
          title: "敢提狂想级目标",
          category: "governance",
          prompt: "喊出数量级目标才会逼出架构重构。\n\n让这个快 100 倍。",
          dont_use_when: "不要滥用最小补丁。",
          notes: "关联 Prompt：P-02, P-24",
        },
        {
          id: "P-09",
          kind: "prompt",
          title: "去黑话",
          category: "alignment",
          prompt: "像正常人一样讲重点",
        },
      ],
    }), "utf8");

    saveStoreAtomic(storePath, normalizeStore({
      prompts: [
        { id: "M-01", kind: "principle", title: "敢提狂想级目标", category: "governance", prompt: "敢提狂想级目标", archived: true },
        { id: "P-09", kind: "prompt", title: "去黑话", category: "alignment", prompt: "像正常人一样讲重点", archived: true, notes: "已由全局规则覆盖" },
      ],
    }));

    const synced = await importJsonFile({ storePath, inPath: jsonPath });
    assert.equal(synced.ok, true);
    const m1 = synced.store.prompts.find((p) => p.id === "M-01");
    assert.ok(m1.prompt.includes("喊出数量级目标才会逼出架构重构。"), "must hydrate insight");
    assert.ok(m1.prompt.includes("让这个快 100 倍。"), "must hydrate quote");
    assert.equal(m1.dont_use_when, "不要滥用最小补丁。", "must preserve dont_use_when");
    assert.ok(m1.notes.includes("P-02") && m1.notes.includes("P-24"), "must preserve related_prompts notes");
    assert.equal(m1.archived, true, "must preserve local archived state on principle");

    const p9 = synced.store.prompts.find((p) => p.id === "P-09");
    assert.equal(p9.archived, true, "import-json must NEVER unarchive locally retired prompts");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PM14: Nested/malformed {{...}} & 【...】 placeholders, extract/render parity, and O(N) adversarial runtime", () => {
  // Nested outer delimiters must NOT swallow inner valid placeholders
  assert.deepEqual(extractVariables("{{outer {{inner}}"), ["inner"]);
  assert.equal(renderPromptTemplate("{{outer {{inner}}", { inner: "X" }), "{{outer X");

  assert.deepEqual(extractVariables("{{{var}}}"), ["var"]);
  assert.equal(renderPromptTemplate("{{{var}}}", { var: "VAL" }), "{VAL}");

  assert.deepEqual(extractVariables("【outer 【inner】"), ["inner"]);
  assert.equal(renderPromptTemplate("【outer 【inner】", { inner: "Y" }), "【outer Y");

  // Unclosed newline or over-40-char outer prefix must still find inner placeholders
  assert.deepEqual(extractVariables("{{unclosed\n{{valid}}"), ["valid"]);
  assert.equal(renderPromptTemplate("{{unclosed\n{{valid}}", { valid: "OK" }), "{{unclosed\nOK");

  const longPrefix = "{{" + "x".repeat(45) + " 【inner】}}";
  assert.deepEqual(extractVariables(longPrefix), ["inner"]);
  assert.equal(renderPromptTemplate(longPrefix, { inner: "Z" }), "{{" + "x".repeat(45) + " Z}}");

  // Malformed stray '}' inside {{...}} rejected without swallowing subsequent valid placeholder
  assert.deepEqual(extractVariables("{{a}b}} {{ok}}"), ["ok"]);
  assert.equal(renderPromptTemplate("{{a}b}} {{ok}}", { "a}b": "BAD", ok: "GOOD" }), "{{a}b}} GOOD");

  // Parity: invalid multiline/empty/whitespace keys are neither extracted nor rendered
  assert.deepEqual(extractVariables("{{a\nb}} {{}} 【】 {{   }} 【   】"), []);
  assert.equal(renderPromptTemplate("{{a\nb}} {{}} 【】", { "a\nb": "NOPE", "": "NOPE" }), "{{a\nb}} {{}} 【】");

  // Adversarial linear-time test: thousands of unclosed delimiters must not go quadratic
  const evil = "{{".repeat(5000) + "{{ok}}" + "【".repeat(5000) + "【ok2】";
  const t0 = performance.now();
  const vars = extractVariables(evil);
  const rendered = renderPromptTemplate(evil, { ok: "A", ok2: "B" });
  const elapsed = performance.now() - t0;
  assert.deepEqual(vars, ["ok", "ok2"]);
  assert.ok(rendered.endsWith("A" + "【".repeat(5000) + "B"));
  assert.ok(elapsed < 50, `Adversarial nested placeholder scan took ${elapsed.toFixed(2)}ms (expected O(N))`);
});

test("PM15: Prototype-pollution safety for __proto__/constructor/toString in renderPromptTemplate & search", () => {
  const tpl = "{{__proto__}} {{constructor}} {{prototype}} {{toString}} {{valueOf}} {{hasOwnProperty}} 【__proto__】 【toString】";
  // Empty plain object must NEVER leak Object.prototype methods/strings
  assert.equal(renderPromptTemplate(tpl, {}), tpl);
  assert.equal(({}).polluted, undefined);

  // JSON-parsed __proto__ / constructor keys must be rejected
  const parsed = JSON.parse('{"__proto__":"evil","constructor":"evil","prototype":"evil","toString":"custom","ok":"yes"}');
  assert.equal(
    renderPromptTemplate("{{__proto__}} {{constructor}} {{prototype}} {{toString}} {{ok}}", parsed),
    "{{__proto__}} {{constructor}} {{prototype}} custom yes",
  );
  assert.equal(({}).polluted, undefined);

  // Prototype-inherited properties must NOT substitute
  const protoCarrier = Object.create({ leaked: "secret" });
  assert.equal(renderPromptTemplate("{{leaked}}", protoCarrier), "{{leaked}}");

  // Null-prototype object & non-primitive values must never throw
  const nullProto = Object.assign(Object.create(null), { repo: "herdr" });
  assert.equal(renderPromptTemplate("{{repo}} {{toString}}", nullProto), "herdr {{toString}}");
  assert.equal(renderPromptTemplate("{{bad}}", { bad: Object.create(null) }), "{{bad}}");

  // Tags named __proto__/constructor/toString must not break preparePrompts/buildPromptPlan
  const store = normalizeStore({
    prompts: [
      { id: "P-01", title: "Proto Test", category: "general", prompt: "body", tags: ["__proto__", "constructor", "toString"] },
    ],
  });
  const prep = preparePrompts(store);
  const plan = buildPromptPlan(prep, { tagFilter: "constructor", query: "toString" });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].id, "P-01");
});

test("PM16: nextPromptId avoids trash ID collisions, case variants, and non-finite/float counters", () => {
  const store = {
    prompts: [{ id: "P-01", title: "A", prompt: "a" }, null],
    trash: [{ id: "p-05", title: "Trashed", prompt: "t" }, { id: " M-04 ", title: "Trashed M", prompt: "m" }, undefined],
    nextPromptNum: 1,
    nextPrincipleNum: 1,
  };
  assert.deepEqual(nextPromptId(store, "prompt"), { id: "P-06", nextNum: 7 });
  assert.deepEqual(nextPromptId(store, "principle"), { id: "M-05", nextNum: 6 });

  // Float / negative / NaN / Infinity counters must sanitize to valid integer IDs
  assert.deepEqual(nextPromptId({ prompts: [], trash: [], nextPromptNum: 2.7 }, "prompt"), { id: "P-02", nextNum: 3 });
  assert.deepEqual(nextPromptId({ prompts: [], trash: [], nextPromptNum: Infinity }, "prompt"), { id: "P-01", nextNum: 2 });
  assert.deepEqual(nextPromptId({ prompts: [], trash: [], nextPromptNum: -10 }, "prompt"), { id: "P-01", nextNum: 2 });
  assert.deepEqual(nextPromptId({ prompts: [], trash: [], nextPromptNum: Number.NaN }, "prompt"), { id: "P-01", nextNum: 2 });
});

test("PM17: mergeImportedStore idempotency, archived/pinned/use_count preservation, and non-mutation of inputs", () => {
  const local = normalizeStore({
    prompts: [
      {
        id: "P-01",
        title: "架构评审",
        category: "architecture",
        prompt: "原始正文",
        archived: true,
        pinned: true,
        use_count: 15,
        last_used_at: 1700000001000,
        tags: ["local-tag"],
        variants: [{ label: "中文版", lang: "zh", text: "原始正文" }],
      },
    ],
    trash: [{ id: "P-09", title: "回收站", category: "general", prompt: "old" }],
    nextPromptNum: 10,
  });
  const incoming = normalizeStore({
    prompts: [
      {
        id: "P-99",
        title: "架构评审", // matches by kind:title with different ID
        category: "architecture",
        prompt: "覆盖尝试",
        archived: false,
        pinned: false,
        use_count: 0,
        tags: ["local-tag", "new-tag"],
        variants: [
          { label: "中文版", lang: "zh", text: "原始正文" },
          { label: "English · Pro", lang: "en", text: "Review the architecture." },
        ],
      },
      { id: "P-02", title: "全新条目", category: "writing", prompt: "写出结论" },
    ],
    nextPromptNum: 5,
  });

  const localSnap = JSON.stringify(local);
  const incSnap = JSON.stringify(incoming);

  const m1 = mergeImportedStore(local, incoming);
  assert.equal(m1.added, 1);
  assert.equal(m1.updated, 1);
  assert.equal(m1.skipped, 0);
  const p1 = m1.store.prompts.find((p) => p.id === "P-01");
  assert.equal(p1.archived, true, "must preserve local archived=true");
  assert.equal(p1.pinned, true, "must preserve local pinned=true");
  assert.equal(p1.use_count, 15, "must preserve local use_count");
  assert.equal(p1.variants.length, 2, "must merge new variant without dupes");
  assert.deepEqual(p1.tags, ["local-tag", "new-tag"]);
  assert.equal(m1.store.trash.length, 1, "must preserve local trash");
  assert.equal(m1.store.nextPromptNum, 100, "must preserve monotonic nextPromptNum across both stores");

  // Inputs must never be mutated
  assert.equal(JSON.stringify(local), localSnap);
  assert.equal(JSON.stringify(incoming), incSnap);

  // Strict idempotency on second merge
  const m2 = mergeImportedStore(m1.store, incoming);
  assert.equal(m2.added, 0);
  assert.equal(m2.updated, 0);
  assert.equal(m2.skipped, incoming.prompts.length);
  assert.deepEqual(m2.store.prompts, m1.store.prompts);
});

test("PM18: CJK + mixed-case search (incl. single-char & full-width space) and deterministic sort tie-breakers", () => {
  const basePrompts = [
    { id: "p-01", title: "GitPanel 性能重写", category: "architecture", prompt: "优化列表渲染", pinned: false, use_count: 5, updated_at: "2026-05-01" },
    { id: "P-01", title: "GitPanel 性能重写大写", category: "architecture", prompt: "优化列表渲染", pinned: false, use_count: 5, updated_at: "2026-05-01" },
    { id: "P-02", title: "排障三件套", category: "debug-review", prompt: "复现与根因", pinned: false, use_count: 5, updated_at: "2026-05-01" },
  ];
  const prepA = preparePrompts(normalizeStore({ prompts: basePrompts }));
  const prepB = preparePrompts(normalizeStore({ prompts: [...basePrompts].reverse() }));

  // CJK single-char, multi-char, mixed-case, full-width space, duplicate tokens
  assert.equal(buildPromptPlan(prepA, { query: "性" }).items.length, 2);
  assert.equal(buildPromptPlan(prepA, { query: "gitpanel\u3000性能重写 性能重写" }).items.length, 2);
  assert.equal(buildPromptPlan(prepA, { query: "P-02" }).items[0].id, "P-02");
  assert.equal(buildPromptPlan(prepA, { query: "不存在的查询xyz" }).items.length, 0);

  // Deterministic tie-breakers across all sort modes regardless of input order
  for (const sortBy of ["smart", "used", "recent"]) {
    const idsA = buildPromptPlan(prepA, { sortBy }).items.map((x) => x.id);
    const idsB = buildPromptPlan(prepB, { sortBy }).items.map((x) => x.id);
    assert.deepEqual(idsA, idsB, `sortBy=${sortBy} must be permutation-invariant`);
  }
});

test("PM19: 2,000-prompt x 500-query exact behavioral equivalence vs naive reference & real speedup benchmark", () => {
  const rng = mulberry32(20261209);
  const cats = ["alignment", "architecture", "debug-review", "governance", "writing", "general"];
  const words = ["性能重写", "架构评审", "代码考古", "排障根因", "去黑话", "属性测试", "refactor", "benchmark", "cache", "index", "async", "quickjs", "gpui", "sqlite", "merge", "unicode"];
  const tagsPool = ["高频", "核心", "日常", "review", "perf", "arch", "qa", "ops", "bug", "docs"];
  const prompts = [];
  for (let i = 1; i <= 2000; i++) {
    const w1 = words[Math.floor(rng() * words.length)];
    const w2 = words[Math.floor(rng() * words.length)];
    const w3 = words[Math.floor(rng() * words.length)];
    prompts.push({
      id: i % 10 === 0 ? `M-${String(i).padStart(2, "0")}` : `P-${String(i).padStart(2, "0")}`,
      title: `Prompt ${i} ${w1} ${w2}`,
      category: cats[Math.floor(rng() * cats.length)],
      prompt: `请针对 {{repo_${i % 20}}} 中的 【模块_${i % 15}】 执行 ${w1} 与 ${w3} 分析，并输出 {{output_fmt}}。`,
      variants: i % 3 === 0 ? [{ label: "English · Pro", lang: "en", text: `Run ${w2} audit on {{repo_${i % 20}}}.` }] : [],
      when_to_use: `当需要 ${w1} 时使用`,
      tags: [tagsPool[i % tagsPool.length], tagsPool[(i * 3) % tagsPool.length]],
      pinned: i <= 20,
      archived: i > 1900,
      use_count: Math.floor(rng() * 50),
      last_used_at: i % 4 === 0 ? 1700000000000 + i * 1000 : 0,
      updated_at: `2026-0${(i % 9) + 1}-${String((i % 28) + 1).padStart(2, "0")}`,
    });
  }
  const store = normalizeStore({ prompts });
  const prepared = preparePrompts(store);
  // Strip _index to exercise naive fallback reference on the exact same prepared items
  const naivePrepared = { categories: prepared.categories, items: prepared.items, catLabelById: prepared.catLabelById };

  const scopes = ["all", "recent", "archived"];
  const sorts = ["smart", "used", "recent"];
  const queries = [];
  for (let q = 0; q < 500; q++) {
    queries.push({
      scope: scopes[q % scopes.length],
      sortBy: sorts[q % sorts.length],
      categoryId: q % 4 === 0 ? cats[q % cats.length] : "__ALL__",
      tagFilter: q % 5 === 0 ? tagsPool[q % tagsPool.length] : null,
      langFilter: q % 7 === 0 ? (q % 2 === 0 ? "bilingual" : "zh") : null,
      query: q % 3 === 0 ? "" : (q % 2 === 0 ? `${words[q % words.length]} ${words[(q * 5 + 3) % words.length]}` : `prompt ${q + 1}`),
    });
  }

  // Verify 100% output equivalence on all 500 queries
  const fastResults = new Array(queries.length);
  const tFast0 = performance.now();
  for (let q = 0; q < queries.length; q++) fastResults[q] = buildPromptPlan(prepared, queries[q]);
  const fastMs = performance.now() - tFast0;

  const naiveResults = new Array(queries.length);
  const tNaive0 = performance.now();
  for (let q = 0; q < queries.length; q++) naiveResults[q] = buildPromptPlan(naivePrepared, queries[q]);
  const naiveMs = performance.now() - tNaive0;

  for (let q = 0; q < queries.length; q++) {
    const f = fastResults[q];
    const n = naiveResults[q];
    assert.deepEqual(f.items.map((x) => x.id), n.items.map((x) => x.id), `Query #${q} item IDs diverged`);
    assert.deepEqual(f.stats, n.stats, `Query #${q} stats diverged`);
    assert.deepEqual(f.categoryFacets, n.categoryFacets, `Query #${q} categoryFacets diverged`);
    assert.deepEqual(f.tagFacets, n.tagFacets, `Query #${q} tagFacets diverged`);
  }

  const speedup = naiveMs / Math.max(fastMs, 0.001);
  assert.ok(speedup >= 3, `Expected >=3x real speedup on 2000x500 workload, got ${speedup.toFixed(2)}x (fast=${fastMs.toFixed(2)}ms, naive=${naiveMs.toFixed(2)}ms)`);
});

test("PM20: recent scope surfaces active & archived used prompts sorted by last_used_at DESC and exits stacked detail on sidebar/batch/new actions", () => {
  const store = normalizeStore({
    prompts: [
      { id: "P-01", title: "Pinned Older", category: "general", prompt: "body alpha", pinned: true, archived: false, use_count: 5, last_used_at: 1000 },
      { id: "P-02", title: "Just Used Unpinned", category: "general", prompt: "body alpha", pinned: false, archived: false, use_count: 1, last_used_at: 5000 },
      { id: "M-02", title: "Archived Recently Used", category: "alignment", prompt: "body alpha", pinned: false, archived: true, use_count: 3, last_used_at: 4000 },
      { id: "P-03", title: "Count Only Legacy", category: "general", prompt: "body beta", pinned: false, archived: false, use_count: 2, last_used_at: 0 },
      { id: "P-04", title: "Never Used", category: "general", prompt: "body alpha", pinned: true, archived: false, use_count: 0, last_used_at: 0 },
    ],
  });
  const prep = preparePrompts(store);
  const naive = { categories: prep.categories, items: prep.items, catLabelById: prep.catLabelById };

  const fastRecent = buildPromptPlan(prep, { scope: "recent" });
  const naiveRecent = buildPromptPlan(naive, { scope: "recent" });
  assert.deepEqual(fastRecent.items.map((x) => x.id), ["P-01", "M-02", "P-03", "P-02"], "default recent tab must sort strictly by use_count DESC then last_used_at DESC across active+archived");
  assert.deepEqual(naiveRecent.items.map((x) => x.id), fastRecent.items.map((x) => x.id));
  assert.equal(fastRecent.stats.recentTotal, 4);

  const fastRecentTime = buildPromptPlan(prep, { scope: "recent", sortBy: "recent_used" });
  const naiveRecentTime = buildPromptPlan(naive, { scope: "recent", sortBy: "recent_used" });
  assert.deepEqual(fastRecentTime.items.map((x) => x.id), ["P-02", "M-02", "P-01", "P-03"], "explicit recent_used sort must still sort by last_used_at DESC");
  assert.deepEqual(naiveRecentTime.items.map((x) => x.id), fastRecentTime.items.map((x) => x.id));

  // Search inside recent scope must also match archived used items identically on fast & naive paths
  const fastQ = buildPromptPlan(prep, { scope: "recent", query: "archived recently" });
  const naiveQ = buildPromptPlan(naive, { scope: "recent", query: "archived recently" });
  assert.deepEqual(fastQ.items.map((x) => x.id), ["M-02"]);
  assert.deepEqual(naiveQ.items.map((x) => x.id), ["M-02"]);

  // Host-contract assertions on overlay/mods/prompt-manager/main.js
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes("exitStackedSubView("), "prompt-manager must define exitStackedSubView");
  const swIdx = pmSrc.indexOf("switchScope(");
  const swBody = pmSrc.slice(swIdx, pmSrc.indexOf("persistStoreSilent(", swIdx));
  assert.ok(swBody.includes("this.exitStackedSubView("), "switchScope must exit stacked detail/editor in non-3-pane mode");
  const newIdx = pmSrc.indexOf("openNewEditor(");
  const newBody = pmSrc.slice(newIdx, pmSrc.indexOf("openEditEditor(", newIdx));
  assert.ok(newBody.includes("this.batchMode = false;"), "openNewEditor must exit batchMode so editor opens immediately");
  assert.ok(pmSrc.includes("buildPromptNavModel("), "narrow & wide nav must render recent/all/categories via buildPromptNavModel");
  assert.ok(pmSrc.includes('p.archived && this.scope !== "archived"'), "promptRow must badge archived items shown inside recent scope");
});

test("PM21: scope-aware categoryFacets reflect archived category moves immediately and editor exposes archive status toggle", () => {
  const store = normalizeStore({
    categories: [
      { id: "governance", label: "工程治理", description: "" },
      { id: "custom-scene", label: "自定义场景", description: "" },
    ],
    prompts: [
      { id: "P-01", title: "Active Gov", category: "governance", prompt: "body 1", archived: false },
      { id: "P-02", title: "Archived Moved", category: "custom-scene", prompt: "body 2", archived: true },
      { id: "M-01", title: "Archived Moved 2", category: "custom-scene", prompt: "body 3", archived: true },
    ],
  });
  const prep = preparePrompts(store);
  const naive = { categories: prep.categories, items: prep.items, catLabelById: prep.catLabelById };

  // In archived scope, custom-scene must immediately show count=2 and filter to both archived items
  const archAllFast = buildPromptPlan(prep, { scope: "archived" });
  const archAllNaive = buildPromptPlan(naive, { scope: "archived" });
  assert.deepEqual(archAllFast.categoryFacets, archAllNaive.categoryFacets);
  assert.equal(archAllFast.categoryFacets.find((c) => c.id === "custom-scene")?.count, 2);
  assert.equal(archAllFast.categoryFacets.find((c) => c.id === "governance")?.count, 0);

  const archCatFast = buildPromptPlan(prep, { scope: "archived", categoryId: "custom-scene" });
  const archCatNaive = buildPromptPlan(naive, { scope: "archived", categoryId: "custom-scene" });
  assert.deepEqual(archCatFast.items.map((x) => x.id).sort(), ["M-01", "P-02"]);
  assert.deepEqual(archCatFast.items.map((x) => x.id), archCatNaive.items.map((x) => x.id));

  // In active scope, custom-scene shows count=0 with archivedCount=2 so sidebar reflects archived moves
  const actFast = buildPromptPlan(prep, { scope: "all" });
  const actNaive = buildPromptPlan(naive, { scope: "all" });
  assert.deepEqual(actFast.categoryFacets, actNaive.categoryFacets);
  const csFacet = actFast.categoryFacets.find((c) => c.id === "custom-scene");
  assert.equal(csFacet.count, 0);
  assert.equal(csFacet.archivedCount, 2);

  // Empty-result early-return path in archived scope must still return archivedCategoryFacets
  const archEmptyFast = buildPromptPlan(prep, { scope: "archived", query: "no_such_token_xyz" });
  const archEmptyNaive = buildPromptPlan(naive, { scope: "archived", query: "no_such_token_xyz" });
  assert.deepEqual(archEmptyFast.categoryFacets, archEmptyNaive.categoryFacets);

  // Host-contract checks on overlay/mods/prompt-manager/main.js
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes("cat.archivedCount"), "categoryRow must display archivedCount when archived prompts exist in a category");
  assert.ok(pmSrc.includes('if (this.scope !== "archived") this.scope = "all"'), "clicking a sidebar category inside archived scope must keep archived scope");
  assert.ok(pmSrc.includes('id("pm-ed-arch-toggle")'), "editor must expose pm-ed-arch-toggle for archived prompts");
  assert.ok(pmSrc.includes("archived: Boolean(ed.archived)"), "saveEditor must persist toggled archived state");
});

// PM22: 200-round insert-to-terminal counting, all-tabs refresh & strict count-DESC sorting property test
test("PM22: clicking insert-to-terminal increments use_count +1 and strictly sorts ALL tabs by use_count DESC across 200 fuzz rounds", () => {
  let seed = 202612103 >>> 0;
  const rng = () => { seed = (seed + 0x6d2b79f5) >>> 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const store = normalizeStore({
    categories: [
      { id: "architecture", label: "架构", description: "" },
      { id: "debug-review", label: "排障", description: "" },
      { id: "governance", label: "治理", description: "" },
    ],
    prompts: [
      { id: "P-01", title: "Pinned Zero", category: "architecture", prompt: "alpha body", pinned: true, archived: false, use_count: 0, last_used_at: 0 },
      { id: "P-02", title: "Unpinned Workhorse", category: "architecture", prompt: "alpha beta", pinned: false, archived: false, use_count: 0, last_used_at: 0 },
      { id: "P-03", title: "Debug Helper", category: "debug-review", prompt: "gamma body", pinned: true, archived: false, use_count: 2, last_used_at: 1000 },
      { id: "M-01", title: "Principle One", category: "governance", prompt: "alpha rule", kind: "principle", pinned: false, archived: false, use_count: 1, last_used_at: 500 },
      { id: "M-02", title: "Principle Two", category: "governance", prompt: "delta rule", kind: "principle", pinned: true, archived: false, use_count: 0, last_used_at: 0 },
      { id: "P-04", title: "Archived Prompt", category: "debug-review", prompt: "alpha archived", pinned: false, archived: true, use_count: 0, last_used_at: 0 },
      { id: "P-05", title: "Archived Pinned", category: "architecture", prompt: "beta archived", pinned: true, archived: true, use_count: 3, last_used_at: 900 },
    ],
  });

  const expectedCounts = new Map(store.prompts.map((p) => [p.id, p.use_count]));
  const scopes = ["all", "recent", "archived"];
  const cats = ["__ALL__", "architecture", "debug-review", "governance"];
  let clock = 10000;

  for (let step = 0; step < 200; step++) {
    const target = store.prompts[Math.floor(rng() * store.prompts.length)];
    clock += 1 + Math.floor(rng() * 50);
    const res = applyPromptUsageBump(store, target.id, clock);
    assert.equal(res.ok, true);
    const nextCount = expectedCounts.get(target.id) + 1;
    expectedCounts.set(target.id, nextCount);
    assert.equal(res.use_count, nextCount, `step ${step}: use_count must increment by exact +1`);
    assert.equal(res.last_used_at, clock, `step ${step}: last_used_at must advance monotonically`);

    const prep = preparePrompts(store);
    const naive = { categories: prep.categories, items: prep.items, catLabelById: prep.catLabelById };

    // Verify ALL 5 tabs + category slice stay strictly sorted by use_count DESC and match naive 100%
    for (const sc of scopes) {
      const cat = step % 3 === 0 ? cats[step % cats.length] : "__ALL__";
      const q = step % 7 === 0 ? "alpha" : "";
      const fast = buildPromptPlan(prep, { scope: sc, categoryId: cat, query: q });
      const ref = buildPromptPlan(naive, { scope: sc, categoryId: cat, query: q });
      assert.deepEqual(fast.items.map((x) => x.id), ref.items.map((x) => x.id), `step ${step} scope=${sc} cat=${cat} fast/naive mismatch`);
      assert.deepEqual(fast.stats, ref.stats);

      for (let i = 0; i + 1 < fast.items.length; i++) {
        const a = fast.items[i];
        const b = fast.items[i + 1];
        assert.ok(a.use_count >= b.use_count, `step ${step} scope=${sc}: ${a.id}(${a.use_count}) must rank >= ${b.id}(${b.use_count})`);
        if (a.use_count === b.use_count) {
          assert.ok(a.last_used_at >= b.last_used_at, `step ${step} scope=${sc}: equal count tie must sort by last_used_at DESC`);
        }
      }
    }

    // Target must immediately appear in `recent` tab with exact updated count
    const recPlan = buildPromptPlan(prep, { scope: "recent" });
    const hit = recPlan.items.find((x) => x.id === target.id);
    assert.ok(hit && hit.use_count === nextCount, `step ${step}: bumped prompt must immediately appear in recent tab with count ${nextCount}`);
  }

  // Unpinned higher-count prompt MUST outrank pinned lower-count prompt under default sort
  const unpinnedTestStore = normalizeStore({
    prompts: [
      { id: "P-10", title: "Pinned Low", category: "general", prompt: "a", pinned: true, use_count: 1, last_used_at: 2000 },
      { id: "P-11", title: "Unpinned High", category: "general", prompt: "b", pinned: false, use_count: 5, last_used_at: 1000 },
    ],
  });
  const unpinnedPlan = buildPromptPlan(preparePrompts(unpinnedTestStore), { scope: "all" });
  assert.deepEqual(unpinnedPlan.items.map((x) => x.id), ["P-11", "P-10"]);

  // Host-contract checks on overlay/mods/prompt-manager/main.js
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes('this.sortBy = "used";'), "prompt-manager must default to count-DESC sort (used)");
  assert.ok(pmSrc.includes("applyPromptUsageBump("), "bumpUsage must use pure applyPromptUsageBump helper");
  assert.ok(pmSrc.includes("syncFromSharedRev(") && pmSrc.includes('shared("prompt-manager.rev")'), "prompt-manager must sync prompt-manager.rev across all open tabs/sidebar instances");
  assert.ok(pmSrc.includes("saved: true"), "persistStoreSilent must re-broadcast prompt-manager.rev after disk commit");
  assert.ok(pmSrc.includes("已用 ${p.use_count} 次"), "detailPanel must display live usage count badge");
});

test("PM23: mergeImportedStore respects trash tombstones, never resurrects deleted prompts or empty categories across 300 fuzz rounds, and refresh button reloads locally", () => {
  let seed = 0x23a01 >>> 0;
  const rng = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const magpiePool = Array.from({ length: 30 }, (_, i) => ({
    id: `P-${String(i + 1).padStart(2, "0")}`,
    title: `Magpie Prompt ${i + 1}`,
    prompt: `Body ${i + 1}`,
    category: i < 10 ? "cat-a" : i < 20 ? "cat-b" : "cat-deleted",
  }));
  const incoming = normalizeStore({
    categories: [
      { id: "cat-a", label: "分类A", description: "" },
      { id: "cat-b", label: "分类B", description: "" },
      { id: "cat-deleted", label: "已删分类", description: "" },
    ],
    prompts: magpiePool,
  });

  // Start with only cat-a & cat-b; all cat-deleted items were deleted into trash
  let local = normalizeStore({
    categories: [
      { id: "cat-a", label: "分类A", description: "" },
      { id: "cat-b", label: "分类B", description: "" },
    ],
    prompts: magpiePool.slice(0, 20),
    trash: magpiePool.slice(20),
  });
  assert.deepEqual(local.categories.map((c) => c.id), ["cat-a", "cat-b"], "normalizeStore must NOT force-inject unused general category");

  const deletedSet = new Set(local.trash.map((t) => t.id));
  for (let round = 0; round < 300; round++) {
    if (rng() < 0.35 && local.prompts.length > 5) {
      const idx = Math.floor(rng() * local.prompts.length);
      const [victim] = local.prompts.splice(idx, 1);
      local.trash.push(victim);
      deletedSet.add(victim.id);
    }
    const merged = mergeImportedStore(local, incoming);
    local = merged.store;
    // Zero deleted prompts may ever resurrect
    for (const p of local.prompts) {
      assert.equal(deletedSet.has(p.id), false, `round=${round}: deleted prompt ${p.id} resurrected on Magpie sync`);
    }
    // Deleted empty category cat-deleted must NEVER resurrect
    assert.equal(local.categories.some((c) => c.id === "cat-deleted"), false,
      `round=${round}: deleted empty category cat-deleted resurrected on Magpie sync`);
  }

  // Brand-new Magpie prompt NOT in trash MUST still import cleanly along with its category
  const withBrandNew = normalizeStore({
    categories: [...incoming.categories, { id: "cat-new", label: "新分类", description: "" }],
    prompts: [...incoming.prompts, { id: "P-99", title: "Brand New", prompt: "fresh", category: "cat-new" }],
  });
  const mNew = mergeImportedStore(local, withBrandNew);
  assert.equal(mNew.added, 1);
  assert.ok(mNew.store.prompts.some((p) => p.id === "P-99"));
  assert.ok(mNew.store.categories.some((c) => c.id === "cat-new"));

  // Top-right ↻ refresh button & cmd === "refresh" must reload local store, NOT syncMagpie
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes('if (cmd === "refresh") this.loadStore(cx);'), "refresh command must reload local store");
  const syncBtnIdx = pmSrc.indexOf('id("pm-sync")');
  assert.ok(syncBtnIdx > 0);
  const syncBtnSlice = pmSrc.slice(syncBtnIdx, syncBtnIdx + 300);
  assert.ok(syncBtnSlice.includes("this.loadStore(cx)"), "top-right refresh icon must call loadStore(cx), not syncMagpie(cx)");
});

test("PM24 [I-PM-FULLTEXT-SEARCH]: LIKE search covers 100% of prompt fields (body/English/when/dont_use/anti_pattern/notes/source/tags/cat/date/aliases) with 300-round fuzz", () => {
  // 1. Normalization 1:1 length invariant + full-width/smart-quote parity
  const sampleRaw = "让提示词“稍微妄想” ２００X ‘Pro’　：Test";
  const sampleNorm = normalizeSearchText(sampleRaw);
  assert.equal(sampleNorm.length, sampleRaw.length, "normalizeSearchText must preserve 1:1 code-unit length");
  assert.equal(sampleNorm, '让提示词"稍微妄想" 200x \'pro\' :test');
  assert.deepEqual(tokenizeSearchQuery("  “稍微妄想”　２００X 200x "), ['"稍微妄想"', "200x"]);

  // 2. Real-world M-01 + every field individually
  const m01 = {
    id: "M-01",
    kind: "principle",
    title: "让提示词“稍微妄想一点”",
    category: "scene-alpha",
    prompt: "注意：\n• 让这个快 200 倍\n• 删掉一半代码库",
    variants: [
      { label: "English · Pro", lang: "en", text: "1. make this 200x faster\n4. find all implicit invariants, formally prove them or find counterexamples" },
    ],
    when_to_use: "Lauren认为提示词应当大胆到近乎妄想。",
    dont_use_when: "把“最小改动”误用为放任一次性 hack 和局部补丁蔓延。",
    anti_pattern: "只做保守微调而不测根因",
    notes: "关联 Prompt：P-02, P-24 · 原理复述",
    source: "https://example.org/lauren-essay",
    tags: ["妄想型", "invariants"],
    lang: "bilingual",
    added_at: "2026-12-06",
    updated_at: "2026-12-09",
  };
  const store1 = normalizeStore({
    categories: [{ id: "scene-alpha", label: "高阶心法组", description: "架构级提速与抽象设计" }],
    prompts: [m01],
  });
  const prep1 = preparePrompts(store1);
  const queriesMustHit = [
    "M-01",
    "稍微妄想",
    '"稍微妄想一点"', // straight quotes match curly quotes
    "２００",         // full-width matches half-width
    "删掉一半代码库",  // prompt body
    "counterexamples", // English variant text
    "English · Pro",   // variant label
    "Lauren",          // when_to_use
    "局部补丁",        // dont_use_when
    "hack",            // dont_use_when ASCII
    "保守微调",        // anti_pattern
    "P-24",            // notes
    "原理复述",        // notes CJK
    "lauren-essay",    // source
    "妄想型",          // tags
    "高阶心法组",      // category label
    "scene-alpha",     // category id
    "心法",            // kind alias
    "双语",            // lang alias
    "2026-12-06",      // added_at
    "english 原理复述", // cross-field multi-token AND
    "妄想 counterexamples",
  ];
  for (const q of queriesMustHit) {
    const plan = buildPromptPlan(prep1, { scope: "all", query: q });
    assert.deepEqual(plan.items.map((x) => x.id), ["M-01"], `query "${q}" must match M-01`);
  }

  // Match snippet identifies non-title fields cleanly and returns null when all tokens hit title
  const itemM01 = prep1.items[0];
  assert.equal(findPromptMatchSnippet(itemM01, "稍微妄想"), null, "title-only match should keep default snippet");
  const enHit = findPromptMatchSnippet(itemM01, "妄想 counterexamples");
  assert.equal(enHit?.field, "English · Pro");
  assert.ok(enHit?.text.toLowerCase().includes("counterexamples"));
  const noteHit = findPromptMatchSnippet(itemM01, "原理复述");
  assert.equal(noteHit?.field, "备注");
  assert.ok(noteHit?.text.includes("原理复述"));
  const dontHit = findPromptMatchSnippet(itemM01, "局部补丁");
  assert.equal(dontHit?.field, "何时勿用");
  assert.ok(dontHit?.text.includes("局部补丁"));
  const antiHit = findPromptMatchSnippet(itemM01, "保守微调");
  assert.equal(antiHit?.field, "反模式");
  const srcHit = findPromptMatchSnippet(itemM01, "lauren-essay");
  assert.equal(srcHit?.field, "来源");

  // 3. 300-round randomized fuzz with 80 prompts across active & archived scopes
  const rng = mulberry32(0x24f00d);
  const fields = [
    { key: "prompt", label: "正文" },
    { key: "variant", label: "English · Pro" },
    { key: "when_to_use", label: "适用时机" },
    { key: "dont_use_when", label: "何时勿用" },
    { key: "anti_pattern", label: "反模式" },
    { key: "notes", label: "备注" },
    { key: "source", label: "来源" },
    { key: "tags", label: "标签" },
  ];
  const baseCats = [
    { id: "cat-1", label: "场景一", description: "描述甲" },
    { id: "cat-2", label: "场景二", description: "描述乙" },
  ];
  const fuzzPrompts = [];
  const canaries = [];
  for (let i = 0; i < 80; i++) {
    const f = fields[i % fields.length];
    const token = `canary_${i}_${Math.floor(rng() * 1e6).toString(36)}`;
    const archived = i >= 65;
    const rec = {
      id: `P-${String(i + 1).padStart(2, "0")}`,
      title: `Entry ${i + 1}`,
      category: baseCats[i % 2].id,
      prompt: "base body text",
      variants: [{ label: "English · Pro", lang: "en", text: "base english text" }],
      when_to_use: "base when",
      dont_use_when: "base dont",
      anti_pattern: "base anti",
      notes: "base notes",
      source: "base source",
      tags: ["base"],
      archived,
    };
    if (f.key === "variant") rec.variants[0].text += ` ${token}`;
    else if (f.key === "tags") rec.tags.push(token);
    else rec[f.key] += ` ${token}`;
    fuzzPrompts.push(rec);
    canaries.push({ id: rec.id, token, label: f.label, archived });
  }
  const prepFuzz = preparePrompts(normalizeStore({ categories: baseCats, prompts: fuzzPrompts }));
  const naiveFuzz = { categories: prepFuzz.categories, items: prepFuzz.items, catLabelById: prepFuzz.catLabelById };

  for (let r = 0; r < 300; r++) {
    const c = canaries[Math.floor(rng() * canaries.length)];
    const scope = c.archived ? "archived" : "all";
    // Mix uppercase/full-width randomly
    const q = r % 3 === 0 ? c.token.toUpperCase() : c.token;
    const fast = buildPromptPlan(prepFuzz, { scope, query: q });
    const naive = buildPromptPlan(naiveFuzz, { scope, query: q });
    assert.deepEqual(fast.items.map((x) => x.id), [c.id], `round ${r}: indexed path missed ${c.id} in ${c.label}`);
    assert.deepEqual(fast.items.map((x) => x.id), naive.items.map((x) => x.id), `round ${r}: fast/naive diverged`);
    const snip = findPromptMatchSnippet(fast.items[0], q);
    assert.equal(snip?.field, c.label, `round ${r}: expected snippet field ${c.label}, got ${snip?.field}`);
    assert.ok(normalizeSearchText(snip?.text || "").includes(c.token), `round ${r}: snippet must contain ${c.token}`);
  }

  // A search without a hit in the archive keeps archivedCategoryFacets
  const archZeroFast = buildPromptPlan(prepFuzz, { scope: "archived", query: "definitely_missing_token_999" });
  const archZeroNaive = buildPromptPlan(naiveFuzz, { scope: "archived", query: "definitely_missing_token_999" });
  assert.equal(archZeroFast.items.length, 0);
  assert.deepEqual(archZeroFast.categoryFacets, archZeroNaive.categoryFacets, "a search without a hit must keep archivedCategoryFacets");

  // Host-contract checks on main.js
  const pmSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
  assert.ok(pmSrc.includes("findPromptMatchSnippet("), "main.js must render match-field snippets via findPromptMatchSnippet");
  assert.ok(pmSrc.includes('id("pm-q-expand-all")') && pmSrc.includes('id("pm-q-expand-arch")'), "main.js empty search state must offer one-click cross-scope expand buttons");
});

test("PM23: buildPromptNavModel enforces single unified narrow strip, concise wide scopes, zero duplicate 全部/全部分类, and progressive archived disclosure across 300 fuzz rounds", () => {
  const rng = mulberry32(0x502301);
  const cats = [
    { id: "c1", label: "土豆姐", count: 31, activeCount: 31, archivedCount: 0 },
    { id: "c2", label: "个人常用", count: 3, activeCount: 3, archivedCount: 0 },
    { id: "c3", label: "修BUG", count: 10, activeCount: 10, archivedCount: 0 },
    { id: "c4", label: "空分类", count: 0, activeCount: 0, archivedCount: 0 },
  ];

  // Zero archived -> archived pill is completely hidden in BOTH narrow and wide
  const clean = buildPromptNavModel({ stats: { total: 44, recentTotal: 23, archivedTotal: 0 }, categoryFacets: cats, scope: "all", categoryId: "__ALL__" });
  assert.equal(clean.showArchived, false);
  assert.deepEqual(clean.wideScopes.map((s) => s.id), ["all", "recent"]);
  assert.deepEqual(clean.narrowPills.map((p) => p.label), ["全部", "常用", "土豆姐", "个人常用", "修BUG"]);
  assert.equal(clean.narrowPills.filter((p) => p.active).length, 1);
  assert.equal(clean.narrowPills.some((p) => p.label === "全部分类" || p.label === "归档" || p.label === "心法" || p.label === "★"), false);

  // Archived > 0 -> progressively revealed in BOTH narrow and wide
  const withArch = buildPromptNavModel({ stats: { total: 43, recentTotal: 23, archivedTotal: 1 }, categoryFacets: cats, scope: "all", categoryId: "__ALL__" });
  assert.equal(withArch.showArchived, true);
  assert.deepEqual(withArch.wideScopes.map((s) => s.id), ["all", "recent", "archived"]);
  assert.equal(withArch.narrowPills[withArch.narrowPills.length - 1].label, "归档");
  assert.equal(withArch.narrowPills[withArch.narrowPills.length - 1].count, 1);

  // 300-round fuzz over all valid (scope, categoryId, archivedTotal) states
  const validScopes = ["all", "recent", "archived"];
  const validCats = ["__ALL__", "c1", "c2", "c3"];
  for (let r = 0; r < 300; r++) {
    const archivedTotal = r % 3 === 0 ? 0 : (1 + Math.floor(rng() * 10));
    const scope = validScopes[Math.floor(rng() * validScopes.length)];
    const categoryId = scope === "all" ? validCats[Math.floor(rng() * validCats.length)] : "__ALL__";
    const nav = buildPromptNavModel({
      stats: { total: 44, recentTotal: 23, archivedTotal },
      categoryFacets: cats,
      scope,
      categoryId,
    });
    assert.equal(nav.showArchived, archivedTotal > 0 || scope === "archived");
    assert.equal(nav.wideScopes.some((s) => s.id === "pinned" || s.id === "principles"), false);
    assert.equal(nav.narrowPills.some((p) => p.label === "全部分类"), false);
    assert.equal(nav.narrowPills.filter((p) => p.active).length, 1, `round ${r} (scope=${scope}, cat=${categoryId}) must have exactly 1 active narrow pill`);
  }
});

test("PM26 [LOSSLESS-EXPORT-IMPORT-ROUNDTRIP]: 100% lossless JSON & Markdown round-trip (all 19 fields, archived, trash, adversarial fences, human MD edits, legacy MD, reject garbage)", async () => {
  const richStore = normalizeStore({
    categories: [
      { id: "修bug", label: "修BUG", description: "线上排障与根因定位" },
      { id: "yolo", label: "yolo", description: "中途不打断" },
      { id: "empty-cat", label: "预留空分类", description: "即使暂时没条目也必须保留" },
    ],
    prompts: [
      {
        id: "P-01",
        kind: "prompt",
        title: "含反引号与多行元数据的 [极端测试] Prompt",
        category: "修bug",
        prompt: "先复现：\n```js\nconsole.log('hi');\n```\n再看嵌套四反引号：\n````markdown\n### [P-999] 假标题\n```yaml herdr-meta\nid: \"FAKE\"\n```\n#### 变体：假变体 [en]\n````\n---\n完成。",
        variants: [
          { label: "English · Pro", lang: "en", text: "Reproduce first:\n```sh\nset -euo pipefail\n```\nFix root cause." },
          { label: "极简版", lang: "zh", text: "复现 -> 定位根因 -> 写测试。" },
        ],
        when_to_use: "复杂排障\n且涉及跨模块状态机",
        dont_use_when: "一行拼写错误没必要走全流程",
        anti_pattern: "不要在没复现前拍脑袋改 \"表面现象\"",
        notes: "避坑说明第一行\n避坑说明第二行：含 ``` 反引号与 \\ 反斜杠",
        source: "2026-12-12 实测沉淀",
        tags: ["排障", "Root-Cause", "@poteto"],
        lang: "bilingual",
        pinned: true,
        archived: false,
        use_count: 17,
        last_used_at: 1797075000000,
        added_at: "2026-12-01",
        updated_at: "2026-12-12",
      },
      {
        id: "M-05",
        kind: "principle",
        title: "已归档思维心法（空正文边界）",
        category: "yolo",
        prompt: "",
        variants: [],
        when_to_use: "架构评审",
        dont_use_when: "",
        anti_pattern: "避免过度设计",
        notes: "归档条目必须 100% 导出并还原",
        source: "内部复盘",
        tags: ["心法"],
        lang: "zh",
        pinned: false,
        archived: true,
        use_count: 3,
        last_used_at: 1797000000000,
        added_at: "2026-11-20",
        updated_at: "2026-12-05",
      },
    ],
    trash: [
      { id: "P-02", kind: "prompt", title: "回收站旧版 A", category: "修bug", prompt: "旧正文 A", notes: "第一次删除", updated_at: "2026-12-07" },
      { id: "P-02", kind: "prompt", title: "回收站新版 B（同 ID 不同快照）", category: "yolo", prompt: "旧正文 B", notes: "第二次删除", updated_at: "2026-12-09" },
    ],
    nextPromptNum: 120,
    nextPrincipleNum: 25,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm26-rt-"));
  try {
    // 1. Export JSON & MD -> restore onto brand-new clean stores (must be 100% identical, zero ghost DEFAULT_CATEGORIES)
    const jsonPath = exportJsonFile(richStore, path.join(tmp, "full.json"));
    const mdPath = exportMarkdownFile(richStore, path.join(tmp, "full.md"));

    // CRLF resilience check (simulate Windows editor re-saving MD with \r\n)
    const crlfMdPath = path.join(tmp, "full-crlf.md");
    fs.writeFileSync(crlfMdPath, fs.readFileSync(mdPath, "utf8").replace(/\n/g, "\r\n"), "utf8");

    const byId = (arr) => Object.fromEntries([...arr].sort((a, b) => a.id.localeCompare(b.id)).map((x) => [x.id, x]));
    const trashSet = (arr) => new Set(arr.map((x) => JSON.stringify(x)));

    for (const [tag, inPath] of [["JSON", jsonPath], ["MD", mdPath], ["MD-CRLF", crlfMdPath]]) {
      const targetStore = path.join(tmp, `clean-${tag}.json`);
      await loadOrSeedStore({ storePath: targetStore, seedStarter: false });
      const res = await importFile({ storePath: targetStore, inPath, mode: "align" });
      assert.equal(res.ok, true, `${tag} import must succeed`);
      assert.deepEqual(res.store.categories, richStore.categories, `${tag}: categories must match 100% (no ghost DEFAULT_CATEGORIES)`);
      assert.deepEqual(byId(res.store.prompts), byId(richStore.prompts), `${tag}: all 19 prompt fields + archived + variants must match 100%`);
      assert.deepEqual(trashSet(res.store.trash), trashSet(richStore.trash), `${tag}: distinct trash snapshots sharing ID must match 100%`);
      assert.equal(res.store.nextPromptNum, richStore.nextPromptNum);
      assert.equal(res.store.nextPrincipleNum, richStore.nextPrincipleNum);

      // Strict idempotency on second import
      const res2 = await importFile({ storePath: targetStore, inPath, mode: "align" });
      assert.equal(res2.added, 0, `${tag} second import added=0`);
      assert.equal(res2.updated, 0, `${tag} second import updated=0`);
      assert.equal(res2.trashSynced, 0, `${tag} second import trashSynced=0`);
      assert.equal(res2.categoriesUpdated, 0, `${tag} second import categoriesUpdated=0`);
    }

    // 2. Human-edited Markdown round-trip (single source of truth inside MD; zero dual-truth drift)
    //    Also verifies: unrelated local prompt is preserved + deleted prompt in trash is restored when present in incoming MD
    const workStore = path.join(tmp, "human-edit-store.json");
    const localExtra = structuredClone(richStore);
    localExtra.prompts.push(normalizePrompt({ id: "P-777", title: "本地独有条目", category: "yolo", prompt: "绝不能被部分导入误删" }));
    // Move P-01 to trash locally to verify explicit import restores it
    const p01Idx = localExtra.prompts.findIndex((x) => x.id === "P-01");
    const [removedP01] = localExtra.prompts.splice(p01Idx, 1);
    localExtra.trash.push(removedP01);
    saveStoreAtomic(workStore, localExtra);

    let editedMd = fs.readFileSync(mdPath, "utf8");
    editedMd = editedMd.replace('pinned: true', 'pinned: false');
    editedMd = editedMd.replace(/notes: "避坑说明第一行[^"]*"/, 'notes: 人工手改无引号备注');
    editedMd = editedMd.replace('tags: ["排障","Root-Cause","@poteto"]', 'tags: 排障, 新标签');
    editedMd = editedMd.replace('复现 -> 定位根因 -> 写测试。', '复现 -> 写失败测试 -> 修复 -> 验证。');
    const editedMdPath = path.join(tmp, "edited.md");
    fs.writeFileSync(editedMdPath, editedMd, "utf8");

    const rEdit = await importMarkdownFile({ storePath: workStore, inPath: editedMdPath, mode: "align" });
    assert.equal(rEdit.ok, true);
    const p01After = rEdit.store.prompts.find((x) => x.id === "P-01");
    assert.ok(p01After, "P-01 explicitly present in MD must be restored from local trash");
    assert.equal(rEdit.store.trash.some((t) => t.id === "P-01"), false, "restored P-01 must be removed from trash");
    assert.equal(p01After.pinned, false, "human edit pinned: false must take effect");
    assert.equal(p01After.notes, "人工手改无引号备注", "human unquoted notes edit must take effect");
    assert.deepEqual(p01After.tags, ["排障", "新标签"], "human comma-separated tags edit must take effect");
    assert.equal(p01After.variants[1].text, "复现 -> 写失败测试 -> 修复 -> 验证。", "human variant body edit must take effect");
    assert.ok(rEdit.store.prompts.some((x) => x.id === "P-777"), "unrelated local-only prompt P-777 must stay intact");

    // 3. Legacy v1 Markdown import compatibility
    const legacyMd = [
      "# Herdr Prompt 库导出",
      "",
      "## 运维场景 (1)",
      "",
      "### [P-88] 旧版导出条目",
      "- **适用时机**：发版前检查",
      "- **标签**：ops, release",
      "",
      "```text",
      "检查磁盘与日志",
      "```",
      "",
      "#### 变体：English · Pro",
      "",
      "```text",
      "Check disk and logs.",
      "```",
    ].join("\n");
    const legacyParsed = parseImportMarkdown(legacyMd);
    assert.equal(legacyParsed.ok, true);
    assert.equal(legacyParsed.format, "herdr-prompts-md-legacy");
    assert.equal(legacyParsed.store.prompts[0].id, "P-88");
    assert.equal(legacyParsed.store.prompts[0].when_to_use, "发版前检查");
    assert.deepEqual(legacyParsed.store.prompts[0].tags, ["ops", "release"]);
    assert.equal(legacyParsed.store.prompts[0].variants[0].text, "Check disk and logs.");

    // 4. Random non-prompt MD / JSON must fail cleanly without mutating target store
    const beforeSnap = fs.readFileSync(workStore, "utf8");
    const bogusMd = path.join(tmp, "README.md");
    fs.writeFileSync(bogusMd, "# Just a normal README\n\nNothing to see here.\n", "utf8");
    const bogusJson = path.join(tmp, "package.json");
    fs.writeFileSync(bogusJson, JSON.stringify({ name: "not-a-prompt-store", version: "1.0.0" }), "utf8");
    const bad1 = await importFile({ storePath: workStore, inPath: bogusMd, mode: "align" });
    const bad2 = await importFile({ storePath: workStore, inPath: bogusJson, mode: "align" });
    assert.equal(bad1.ok, false);
    assert.equal(bad2.ok, false);
    assert.equal(fs.readFileSync(workStore, "utf8"), beforeSnap, "rejected imports must never touch prompts.json");

    // 5. main.js contract: export/import must await saveQueue before spawning store.mjs and accept MD+JSON
    const pmMainSrc = fs.readFileSync(new URL("../overlay/mods/prompt-manager/main.js", import.meta.url), "utf8");
    assert.ok(pmMainSrc.includes("await this.saveQueue;"), "main.js export/import must await saveQueue to prevent stale exports");
    assert.ok(pmMainSrc.includes('"import-file"') && pmMainSrc.includes('"align"'), "main.js import must use import-file --mode align");
    assert.ok(pmMainSrc.includes("net.daringfireball.markdown"), "main.js picker must accept Markdown files");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PM27 [SELECTABLE-VERBATIM-BODY]: detail body renders as selectable TextView whose Markdown decodes back to the exact prompt lines (no markup, no &nbsp;) across 500 fuzz rounds", () => {
  const PUNCT = /[!-\/:-@\[-`{-~]/;
  // Minimal CommonMark inline decoder for our output: `\<punct>` -> punct, trailing lone `\` -> hard break.
  const decode = (md) => (md === "" ? [] : md.split("\n")).map((line) => {
    let text = "", hardBreak = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "\\") {
        if (i === line.length - 1) { hardBreak = true; break; }
        assert.ok(PUNCT.test(line[i + 1]), `backslash must escape ASCII punctuation: ${JSON.stringify(line)}`);
        text += line[++i];
        continue;
      }
      assert.ok(!PUNCT.test(c), `unescaped Markdown punctuation ${JSON.stringify(c)} in ${JSON.stringify(line)}`);
      text += c;
    }
    return { text, hardBreak };
  });
  const expected = (src) => {
    const out = [];
    for (const l of String(src).replace(/\r\n?/g, "\n").split("\n").map((x) => x.replace(/^[ \t]+|[ \t]+$/g, ""))) {
      if (l || (out.length && out[out.length - 1] !== "")) out.push(l);
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    return out;
  };
  const alphabet = ["a", "Z", "9", " ", "  ", "\t", "\n", "\n\n", "\r\n", "#", "-", "*", "_", "`", ">", "<", "&", "[", "]", "(", ")", "!", "|", "~", "+", ".", "1.", "\\", "{{x}}", "【变量】", "中文", "—", "\u00a0", "https://a.b/c?d=e&f", "---", "```", "<b>"];
  const check = (src) => {
    const md = promptBodyMarkdown(src);
    assert.ok(!md.includes("&nbsp;"), "must never introduce &nbsp; (copied commands must stay shell-safe)");
    const lines = decode(md);
    const want = expected(src);
    assert.deepEqual(lines.map((l) => l.text), want, `verbatim mismatch for ${JSON.stringify(src)}`);
    lines.forEach((l, i) => {
      assert.ok(!/^[ \t]/.test(md.split("\n")[i]), "no leading indentation (would become a code block)");
      const nextHasText = i + 1 < lines.length && lines[i + 1].text !== "";
      assert.equal(l.hardBreak, nextHasText && l.text !== "", "hard break exactly between consecutive non-empty lines (never before a gap/end)");
    });
    assert.equal((md.match(/\u00a0/g) || []).length, (String(src).match(/\u00a0/g) || []).length, "no-break spaces are neither added nor dropped");
  };
  check("");
  check("# 1. 查看状态\nmytool status          # 全部项目\n\n\n---\n  mytool sync list -l demo-session\n");
  let seed = 0x5eed27;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let round = 0; round < 500; round++) {
    let src = "";
    for (let k = rnd(40); k > 0; k--) src += alphabet[rnd(alphabet.length)];
    check(src);
  }

  const mainSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../overlay/mods/prompt-manager/main.js"), "utf8");
  assert.match(mainSrc, /TextView\.markdown\("pm-d-body", promptBodyMarkdown\(rendered\)\)\.raw_html\(false\)\.selectable\(true\)/, "detail body must be a selectable verbatim TextView");
  assert.ok(!/text_color\(t\.foreground\)\.child\(rendered\)/.test(mainSrc), "detail body must not regress to an unselectable plain div");
});

// Texts that break a Markdown file, a JSON line or a heading when they are written there as they are.
const HOSTILE = ["```", "````", "`x`", "\r", "\r\n", "\n", "\n\n", "\u2028", "\u2029", "---", "### [P-9] a heading", "## 回收站 (9)", "#### 变体：假 [en]", "```yaml herdr-meta\nid: P-1", "```text herdr-body", "```json herdr-store\n{}\n```",
  "\"", "\\", "\\n", ": ", "id: P-1", "true", "[1]", "{{名字}}", "正文", "plain words", "- **标签**：x", " ", "\t", "é", "😀"];

/** A library somebody could have. Each text has `#n#` in it, so that it can be looked for afterwards. */
function randomLibrary(r, { ids = 12, name = "", text = () => "", bin = 0 } = {}) {
  let n = 0;
  const int = (m) => Math.floor(r() * m), pick = (list) => list[int(list.length)], some = (p, value) => (r() < p ? value() : "");
  const words = () => `${text()}#${name}${++n}#${text()}`;
  const cats = ["work", "修bug", "yolo"].filter(() => r() < 0.7).map((id) => ({ id, label: `${id} ${words()}`, description: some(0.6, words) }));
  const one = (id) => ({
    id, kind: id.startsWith("M") ? "principle" : "prompt", title: words(), prompt: words(), category: pick(cats)?.id ?? "general",
    variants: Array.from({ length: int(3) }, (_, i) => ({ label: `v${i} ${words()}`, lang: pick(["zh", "en"]), text: words() })),
    when_to_use: some(0.5, words), dont_use_when: some(0.3, words), anti_pattern: some(0.3, words), notes: some(0.5, words), source: some(0.3, words),
    tags: ["ops", "review", "c:d", "标签"].filter(() => r() < 0.4), pinned: r() < 0.3, archived: r() < 0.3, use_count: int(5), last_used_at: int(3) * 1e12, added_at: "2026-01-02", updated_at: `2026-0${1 + int(9)}-01`,
  });
  const all = Array.from({ length: ids }, (_, i) => `${i % 4 === 3 ? "M" : "P"}-${String(i + 1).padStart(2, "0")}`);
  return {
    categories: cats, prompts: all.filter(() => r() < 0.5).sort(() => r() - 0.5).map(one),
    trash: Array.from({ length: bin || int(4) }, () => one(pick(all))), nextPromptNum: int(40), nextPrincipleNum: int(40),
  };
}
const texts = (x) => new Set(JSON.stringify(x).match(/#[a-z]*\d+#/g));

test("PM28: any library comes back from its Markdown and its JSON as it was, and a damaged file is refused", () => {
  for (let seed = 2800; seed < 3000; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), at = `seed ${seed}`;
    const lib = normalizeStore(randomLibrary(r, { ids: 8, bin: seed % 50 ? 0 : 230, text: () => Array.from({ length: int(4) }, () => HOSTILE[int(HOSTILE.length)]).join("") }));
    const md = formatExportMarkdown(lib), empty = () => normalizeStore({ revision: 0 });
    for (const [kind, raw] of [["JSON", JSON.parse(JSON.stringify(lib))], ...[["Markdown", md], ["Markdown saved on Windows", md.replace(/\n/g, "\r\n")]].map(([k, text]) => {
      const res = parseImportMarkdown(text);
      assert.ok(res.ok, `${at}: ${k} is read (${res.error})`);
      return [k, res.rawStore];
    })]) {
      const back = mergeImportedStore(empty(), raw, { mode: "align" }).store;
      assert.deepEqual(back.prompts, lib.prompts, `${at}: every prompt, in its order, from ${kind}`);
      assert.deepEqual(back.trash, lib.trash, `${at}: 回收站 from ${kind}`);
      if (lib.categories.length) assert.deepEqual(back.categories, lib.categories, `${at}: the categories from ${kind}`);
      assert.deepEqual([back.nextPromptNum, back.nextPrincipleNum], [lib.nextPromptNum, lib.nextPrincipleNum], `${at}: the next numbers from ${kind}`);
      const again = mergeImportedStore(back, raw, { mode: "align" });
      assert.deepEqual([again.added, again.updated, again.trashSynced, again.categoriesUpdated], [0, 0, 0, 0], `${at}: a second import of ${kind} changes nothing`);
    }

    // A heading stays one line that says nothing else, or a reader of the file is misled.
    const own = lib.prompts.length + lib.trash.length, blocks = md.split("\n").reduce((s, line) => {
      const ticks = /^`{3,}/.exec(line)?.[0].length ?? 0;
      if (s.open) return ticks === s.open && line.length === ticks ? { ...s, open: 0 } : s;
      return ticks ? { ...s, open: ticks } : { ...s, heads: s.heads + /^### /.test(line) };
    }, { open: 0, heads: 0 });
    assert.deepEqual(blocks, { open: 0, heads: own }, `${at}: one heading for each prompt`);

    // Cut off anywhere: refused, or what did come is whole.
    for (let k = 0; k < 6; k++) {
      const cut = 1 + int(md.length - 1), res = parseImportMarkdown(md.slice(0, cut));
      for (const p of res.ok ? [...res.store.prompts, ...res.store.trash] : []) {
        assert.ok([...lib.prompts, ...lib.trash].some((x) => x.id === p.id && x.title === p.title && x.prompt === p.prompt && x.notes === p.notes), `${at}: ${p.id} is a part of a prompt, from a file cut at ${cut}`);
      }
    }
    // One prompt twice, one without its text, the head twice.
    const starts = [...md.matchAll(/^### \[.*\n\n`+yaml herdr-meta$/gm)].map((m) => m.index).filter((i) => md.indexOf("bucket: \"prompts\"", i) > 0);
    const from = md.indexOf("\n### ["), head = md.slice(0, md.indexOf("\n## ") + 1 || md.length);
    if (lib.prompts.length && !md.includes("herdr-body\nid") && lib.prompts.every((p) => !p.prompt.includes("###") && !p.title.includes("#### "))) {
      const next = lib.prompts.length + lib.trash.length > 1 ? md.indexOf("\n### [", from + 1) : md.length;
      assert.equal(parseImportMarkdown(md.slice(0, next) + md.slice(from, next) + md.slice(next)).ok, false, `${at}: a prompt that is there twice is refused`);
      const body = md.indexOf("\n#### ", from), end = md.indexOf("\n#### ", body + 1);
      if (starts.length && body > 0 && (end < 0 || end > next)) assert.equal(parseImportMarkdown(md.slice(0, body) + md.slice(next)).ok, false, `${at}: a prompt without its text is refused`);
    }
    assert.equal(parseImportMarkdown(head + md).ok, false, `${at}: two heads are refused`);
  }
});

test("PM29: an import loses nothing that was written here, brings all that was sent, and keeps what it does not mention", () => {
  const freeze = (x) => { if (x && typeof x === "object") Object.values(Object.freeze(x)).forEach(freeze); return x; };
  for (let seed = 2900; seed < 3300; seed++) {
    const r = mulberry32(seed), at = `seed ${seed}`, mine = freeze(normalizeStore(randomLibrary(r, { name: "a" }))), raw = randomLibrary(r, { name: "b" });
    // Some of it is the same prompt again: with another count or pin, or only a few of its fields.
    raw.prompts = raw.prompts.map((p) => {
      const own = [...mine.prompts, ...mine.trash].find((x) => x.id === p.id), kind = r();
      if (own && kind < 0.3) return { ...structuredClone(own), use_count: 90, pinned: !own.pinned, updated_at: "2026-12-31" };
      return kind < 0.7 ? Object.fromEntries(Object.entries(p).filter(([k]) => k === "id" || r() < 0.6)) : p;
    });
    freeze(raw);
    const out = mergeImportedStore(mine, raw, { mode: "align" }).store, left = texts(out);
    for (const x of texts(mine)) assert.ok(left.has(x), `${at}: ${x} was here and is gone`);
    const sent = texts(normalizeStore(raw).prompts);
    for (const x of sent) assert.ok(left.has(x), `${at}: ${x} was sent and did not come`);
    for (const p of raw.prompts) {
      const now = out.prompts.find((x) => x.id === p.id), norm = normalizePrompt(p), old = mine.prompts.find((x) => x.id === p.id);
      assert.ok(now, `${at}: ${p.id} is in the list`);
      for (const k of ["title", "prompt", "variants", "when_to_use", "dont_use_when", "anti_pattern", "notes", "source", "tags", "category", "pinned", "archived", "use_count", "added_at"]) {
        if (k in p) assert.deepEqual(now[k], norm[k], `${at}: ${p.id} has the ${k} that was sent`);
        else if (old) assert.deepEqual(now[k], old[k], `${at}: ${p.id} keeps its ${k}, nothing was said of it`);
      }
      if (old && JSON.stringify({ ...now, pinned: 0, archived: 0, use_count: 0, updated_at: 0, category: 0 }) === JSON.stringify({ ...old, pinned: 0, archived: 0, use_count: 0, updated_at: 0, category: 0 })) {
        assert.equal(out.trash.filter((x) => x.prompt === old.prompt).length, mine.trash.filter((x) => x.prompt === old.prompt).length, `${at}: ${p.id} is not kept twice for a count, a pin or a date`);
      }
    }
    for (const c of mine.categories) {
      const now = out.categories.find((x) => x.id === c.id);
      assert.ok(now.label === c.label && (!c.description || now.description === c.description), `${at}: the category ${c.id} keeps its name and its note`);
    }
    // Every number is one prompt, and the next one that is given out is free.
    assert.equal(new Set(out.prompts.map((p) => p.id)).size, out.prompts.length, `${at}: a number is given twice`);
    for (const kind of ["prompt", "principle"]) assert.ok(![...out.prompts, ...out.trash].some((p) => p.id === nextPromptId(out, kind).id), `${at}: the next ${kind} gets a number that is in use`);
    const again = mergeImportedStore(out, raw, { mode: "align" });
    assert.deepEqual([again.added, again.updated, again.trashSynced], [0, 0, 0], `${at}: the same file again changes nothing`);
  }
});

const storeScript = fileURLToPath(new URL("../overlay/mods/prompt-manager/store.mjs", import.meta.url));

test("PM30: programs that write at once lose nothing of each other, also after one that died with the lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm30-")), file = path.join(dir, "prompts.json");
  try {
    saveStoreAtomic(file, { prompts: [], trash: [] });
    const dead = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" });
    fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: Number(dead), host: os.hostname(), token: "gone" }));
    const writer = `import { loadOrSeedStore, saveStoreAtomic } from ${JSON.stringify(storeScript)};
      const [file, who] = process.argv.slice(1);
      for (let k = 0; k < 8; k++) for (;;) {
        const { store } = await loadOrSeedStore({ storePath: file, seedStarter: false });
        store.prompts.push({ id: who + "-" + k, title: who + k, prompt: "x" });
        if (saveStoreAtomic(file, store, { expectedRevision: store.revision }).ok) break;
      }`;
    const ends = await Promise.all(["A", "B", "C", "D"].map((who) => new Promise((done) => execFile(process.execPath, ["--input-type=module", "-e", writer, file, who], (err, _out, stderr) => done(err ? stderr : "")))));
    assert.deepEqual(ends, ["", "", "", ""], "every program came to its end");
    const now = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(now.prompts.map((p) => p.id).sort(), ["A", "B", "C", "D"].flatMap((w) => Array.from({ length: 8 }, (_, k) => `${w}-${k}`)), "each one's prompts are all there");
    assert.equal(now.revision, 33, "each save has a number of its own");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("PM31: a damaged library is named and left alone, and no number of a save is ever given twice", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm31-"));
  try {
    for (let seed = 3100; seed < 3155; seed++) {
      const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)], file = path.join(dir, `${seed}`, "prompts.json"), trail = [];
      const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null), good = (s) => { try { return typeof JSON.parse(s) === "object"; } catch { return false; } };
      let n = 0, top = saveStoreAtomic(file, { prompts: [{ id: "P-01", title: `#${++n}#`, prompt: "x" }] }).revision;
      for (let step = 0; step < 8; step++) {
        const at = () => `seed ${seed}: ${trail.join(" · ")}`;
        if (r() < 0.35) {
          const which = pick(["", "", ".bak", ".rev", ".lock"]), text = read(file + which) ?? "{\"pid\":1}";
          trail.push(`damage prompts.json${which}`);
          fs.writeFileSync(file + which, pick([text.slice(0, int(text.length)), "", "\0\0\0\0", "7", `${text}}`]));
        }
        else if (r() < 0.2) { // somebody takes the file away, or puts the backup in its place
          const back = r() < 0.6 && read(`${file}.bak`) !== null && good(read(`${file}.bak`));
          trail.push(back ? "the backup is put back" : "the file is taken away");
          if (back) fs.copyFileSync(`${file}.bak`, file); else fs.rmSync(file, { force: true });
        }
        const was = { main: read(file), bak: read(`${file}.bak`), lock: read(`${file}.lock`) }, op = pick(["save", "save", "save at", "load", "import"]);
        trail.push(op);
        let out = null, error = null;
        const next = { prompts: [{ id: "P-01", title: `#${++n}#`, prompt: "x" }] };
        try {
          if (op === "save") out = saveStoreAtomic(file, next);
          else if (op === "save at") { const res = saveStoreAtomic(file, next, { expectedRevision: r() < 0.5 ? top : top - 1 }); out = res.ok ? res : null; }
          else if (op === "load") out = (await loadOrSeedStore({ storePath: file, seedStarter: false })).store;
          else { fs.writeFileSync(path.join(dir, "in.json"), JSON.stringify(next)); out = (await importFile({ storePath: file, inPath: path.join(dir, "in.json") })).store; }
        } catch (e) { error = e; }
        if (error || !out) {
          assert.deepEqual([read(file), read(`${file}.bak`)], [was.main, was.bak], `a refused ${op} leaves the files alone (${at()})`);
          if (error) assert.match(error.message, new RegExp(path.basename(dir)), `${op} says which file it is (${at()})`);
        } else {
          assert.ok(was.main === null || good(was.main), `${op} over a damaged library (${at()})`);
          assert.ok(!was.lock, `${op} past a damaged lock (${at()})`);
          if (op === "load" && was.main !== null) assert.equal(out.revision, JSON.parse(was.main).revision);
          else {
            assert.ok(out.revision > top, `${op} gives out ${out.revision} again, ${top} was used (${at()})`);
            top = out.revision;
          }
        }
        // Somebody repairs what was damaged, sometimes.
        if (r() < 0.6) fs.rmSync(`${file}.lock`, { force: true });
        if (r() < 0.6 && !good(read(`${file}.rev`) ?? "{}")) fs.writeFileSync(`${file}.rev`, JSON.stringify({ revision: top }));
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("PM32: the store's script works through a linked folder, takes a library in parts, and refuses one that is cut off", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-pm32-")), link = path.join(dir, "mods"), file = path.join(dir, "prompts.json");
  try {
    fs.symlinkSync(path.dirname(storeScript), link);
    const run = (args) => new Promise((done) => execFile(process.execPath, [path.join(link, "store.mjs"), ...args, "--store", file], (err, stdout) => done({ code: err?.code ?? 0, stdout })));
    const first = await run(["load"]);
    assert.ok(first.stdout && JSON.parse(first.stdout).ok, "a load through the link answers");
    let revision = JSON.parse(first.stdout).revision;
    for (let seed = 3200; seed < 3206; seed++) {
      const r = mulberry32(seed), lib = normalizeStore(randomLibrary(r)), text = JSON.stringify(lib), cut = seed % 3 === 0, size = 1 + Math.floor(r() * 900);
      const parts = (cut ? text.slice(0, 1 + Math.floor(r() * (text.length - 1))) : text).match(new RegExp(`[^]{1,${size}}`, "g")).map((t, i) => { const f = path.join(dir, `in-${i}`); fs.writeFileSync(f, t); return f; });
      const before = fs.readFileSync(file, "utf8"), res = await run(["save", ...parts.flatMap((f) => ["--in", f]), "--expected-rev", String(revision)]);
      assert.ok(parts.every((f) => !fs.existsSync(f)), `seed ${seed}: the parts are taken away`);
      assert.ok(res.stdout, `seed ${seed}: the script answers`);
      assert.equal(JSON.parse(res.stdout).ok, !cut, `seed ${seed}: ${cut ? "a library that is cut off is refused" : res.stdout}`);
      if (cut) { assert.equal(fs.readFileSync(file, "utf8"), before, `seed ${seed}: nothing of it is written`); continue; }
      revision = JSON.parse(res.stdout).revision;
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).prompts, lib.prompts, `seed ${seed}: all of it is on disk`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("PM33: every word somebody wrote finds its prompt, however it is typed, and a list counts what is in it", () => {
  const other = { " ": "\u3000", "\"": "\u201C", "'": "\u2019" }, wide = (s) => [...s].map((c) => other[c] ?? (c > " " && c <= "~" ? String.fromCharCode(c.charCodeAt(0) + 0xFEE0) : c)).join("");
  for (let seed = 3400; seed < 3700; seed++) {
    const r = mulberry32(seed), int = (n) => Math.floor(r() * n), pick = (list) => list[int(list.length)];
    const lib = normalizeStore(randomLibrary(r, { text: () => pick(["", "Don't ", "say \"Hi\" ", "修 Bug ", "(A+B) "]) })), ready = preparePrompts(lib);
    for (const scope of ["all", "archived"]) {
      const { categoryFacets } = buildPromptPlan(ready, { scope });
      for (const c of categoryFacets) assert.equal(c.count, lib.prompts.filter((p) => p.category === c.id && p.archived === (scope === "archived")).length, `seed ${seed}: ${c.id} in ${scope}`);
    }
    for (const p of lib.prompts) {
      const written = [p.id, p.title, p.prompt, p.when_to_use, p.dont_use_when, p.anti_pattern, p.notes, p.source, ...p.tags, ...p.variants.flatMap((v) => [v.label, v.text]), lib.categories.find((c) => c.id === p.category)?.label].filter((x) => x?.trim());
      const from = pick(written).trim(), a = int(from.length), part = r() < 0.3 ? from : from.slice(a, a + 1 + int(from.length - a)), typed = pick([(s) => s, (s) => s.toUpperCase(), wide, (s) => `  ${s}\u3000`])(part);
      if (!typed.trim()) continue;
      const got = buildPromptPlan(ready, { scope: p.archived ? "archived" : "all", query: typed }).items;
      assert.ok(got.some((x) => x.id === p.id), `seed ${seed}: "${typed}" of "${from}" does not find ${p.id}`);
      if (/^#\d+#$/.test(part)) {
        const has = lib.prompts.filter((x) => x.archived === p.archived && (JSON.stringify(x).includes(part) || lib.categories.some((c) => c.id === x.category && c.label.includes(part))));
        assert.deepEqual(got.map((x) => x.id).sort(), has.map((x) => x.id).sort(), `seed ${seed}: "${typed}" finds another`);
      }
    }
  }
});

test("PM34: a file that is added to a library changes no word that is there, fills what is empty, and brings back nothing that was deleted", () => {
  for (let seed = 3700; seed < 4000; seed++) {
    const r = mulberry32(seed), at = `seed ${seed}`, mine = normalizeStore(randomLibrary(r, { name: "a" })), theirs = normalizeStore(randomLibrary(r, { name: "b" })), before = JSON.stringify([mine, theirs]);
    const out = mergeImportedStore(mine, theirs).store, gone = mine.trash.map((p) => p.id);
    assert.equal(JSON.stringify([mine, theirs]), before, `${at}: what was given is changed`);
    assert.deepEqual(out.trash, mine.trash, `${at}: 回收站 stays as it is`);
    for (const p of theirs.prompts) {
      const old = mine.prompts.find((x) => x.id === p.id), now = out.prompts.find((x) => x.id === p.id);
      assert.equal(Boolean(now), Boolean(old) || !gone.includes(p.id), `${at}: ${p.id}, which ${old ? "is here" : gone.includes(p.id) ? "was deleted" : "is new"}`);
      if (!old && now) assert.deepEqual(now, p, `${at}: ${p.id} is new`);
      if (old) for (const k of ["title", "prompt", "when_to_use", "dont_use_when", "anti_pattern", "notes", "source"]) assert.equal(now[k], old[k] || p[k], `${at}: the ${k} of ${p.id}`);
      if (old) for (const v of [...old.variants, ...p.variants]) assert.ok(now.variants.some((x) => x.text === v.text), `${at}: a variant of ${p.id} is missing`);
    }
    for (const c of mine.categories) assert.deepEqual(out.categories.find((x) => x.id === c.id), { ...c, description: c.description || theirs.categories.find((x) => x.id === c.id)?.description || "" }, `${at}: the category ${c.id}`);
  }
});
