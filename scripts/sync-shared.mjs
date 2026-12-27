#!/usr/bin/env node
// Single-Source-of-Truth (SSOT) mirror checker & syncer for cross-mod shared modules.
// Herdr QuickJS forbids cross-mod `../` imports (LINT-ARCH-1); this script guarantees
// every duplicated shared module stays byte-identical across all consuming mods.
// Usage:
//   node scripts/sync-shared.mjs --check   # verify 0 drift (default)
//   node scripts/sync-shared.mjs --sync    # propagate canonical source -> all mirrors
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Each shared module and the mod whose copy is edited. Every other mod that has or imports a file of that name gets the same.
const SHARED = {
  "scroll-lane.js": "spaces-sidebar",
  "agent-state.js": "session-manager",
  "agent-draft.js": "session-manager",
  "restart-lock.js": "session-manager",
  "link-router.js": "file-editor",
  "link-target.js": "file-editor",
  "link-scan.js": "file-editor",
  "open-command.js": "file-editor",
  "host-files.js": "web-viewer",
  "port-tunnel.js": "web-viewer",
  "open-port.js": "spaces-sidebar",
  "leave-guard.js": "prompt-manager",
  "turn-ask.js": "git-diff",
  "app-config.js": "powertools-settings",
  "git-guard.js": "git-panel",
  "git-remote-err.js": "git-panel",
  "remote-refresh-err.js": "git-panel",
  "worktree-loss.js": "agent-orchestrator",
  "pr-store.js": "git-panel",
  "agent-targets.js": "git-diff",
  "agent-send.mjs": "agent-orchestrator",
  "typed-screen.mjs": "agent-orchestrator",
  "send-to-agent.js": "agent-orchestrator",
  "limit-read.js": "agent-usage",
  "platform-runtime.js": "file-editor",
  "muted-agents.js": "spaces-sidebar",
  "machine-meta.js": "spaces-sidebar",
  "session-name.js": "spaces-sidebar",
  "daemon-fetch.js": "file-editor",
  "tool-bin.js": "file-editor",
  "paths.js": "file-editor",
  "open-external.js": "file-editor",
  "overlay-guard.js": "web-viewer",
  "session-ref.js": "session-manager",
  "session-text.js": "session-manager",
  "sidebar.js": "tabs-names",
  "lib.js": "hopback",
  "models.js": "git-panel",
  "shortcut.js": "file-editor",
  "remote.js": "file-editor",
  "fieldkeys.js": "file-editor",
  "external-apps.js": "file-explorer",
  "alias.js": "spaces-sidebar",
  "web-panel-guard.js": "web-viewer",
  "backdrop-core.js": "web-viewer",
};

const MODS = path.join(REPO_ROOT, "overlay/mods");
const sources = new Map(fs.readdirSync(MODS).filter((mod) => fs.statSync(path.join(MODS, mod)).isDirectory()).map((mod) => {
  const files = fs.readdirSync(path.join(MODS, mod)).filter((f) => /\.m?js$/.test(f));
  return [mod, { files, text: files.map((f) => fs.readFileSync(path.join(MODS, mod, f), "utf8")).join("\n") }];
}));
const has = (mod, name) => sources.get(mod).files.includes(name) || sources.get(mod).text.includes(`"./${name}"`);

export const SHARED_MIRRORS = [
  ...Object.entries(SHARED).map(([name, home]) => ({
    name,
    source: `overlay/mods/${home}/${name}`,
    mirrors: [...sources.keys()].filter((mod) => mod !== home && has(mod, name)).map((mod) => `overlay/mods/${mod}/${name}`),
  })),
  { name: "docview-core", source: "overlay/mods/docview/core.js", mirrors: ["overlay/mods/file-editor/docview-core.js"] },
];

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);

export function checkSharedMirrors(root = REPO_ROOT) {
  const drifts = [];
  for (const group of SHARED_MIRRORS) {
    const srcPath = path.join(root, group.source);
    if (!fs.existsSync(srcPath)) {
      drifts.push({ name: group.name, source: group.source, mirror: group.source, reason: "canonical source missing" });
      continue;
    }
    const expectedBuf = fs.readFileSync(srcPath);
    const srcHash = sha(expectedBuf);
    for (const rel of group.mirrors) {
      const dstPath = path.join(root, rel);
      if (!fs.existsSync(dstPath)) {
        drifts.push({ name: group.name, source: group.source, mirror: rel, reason: "mirror missing" });
        continue;
      }
      const dstBuf = fs.readFileSync(dstPath);
      if (!expectedBuf.equals(dstBuf)) {
        drifts.push({
          name: group.name,
          source: group.source,
          mirror: rel,
          reason: `hash mismatch (source=${srcHash}, mirror=${sha(dstBuf)})`,
        });
      }
    }
  }
  return drifts;
}

export function syncSharedMirrors(root = REPO_ROOT) {
  const updated = [];
  for (const group of SHARED_MIRRORS) {
    const expectedBuf = fs.readFileSync(path.join(root, group.source));
    for (const rel of group.mirrors) {
      const dstPath = path.join(root, rel);
      const cur = fs.existsSync(dstPath) ? fs.readFileSync(dstPath) : null;
      if (!cur || !expectedBuf.equals(cur)) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, expectedBuf);
        updated.push(rel);
      }
    }
  }
  return updated;
}

const isCli = process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const doSync = process.argv.includes("--sync");
  if (doSync) {
    const updated = syncSharedMirrors();
    console.log(`[SYNC-SHARED] Synced ${updated.length} mirror file(s)${updated.length ? `: ${updated.join(", ")}` : " (already in sync)"}.`);
    process.exit(0);
  }
  const drifts = checkSharedMirrors();
  if (drifts.length > 0) {
    console.error(`[SYNC-SHARED FAILED] Found ${drifts.length} drifted mirror(s) — run 'node scripts/sync-shared.mjs --sync':`);
    for (const d of drifts) console.error(`  - ${d.mirror} != ${d.source} (${d.reason})`);
    process.exit(1);
  }
  const totalMirrors = SHARED_MIRRORS.reduce((n, g) => n + g.mirrors.length, 0);
  console.log(`[SYNC-SHARED PASS] 0 drift across ${SHARED_MIRRORS.length} groups (${totalMirrors} mirrors).`);
}
