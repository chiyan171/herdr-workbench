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

export const SHARED_MIRRORS = [
  {
    name: "scroll-lane.js",
    source: "overlay/mods/spaces-sidebar/scroll-lane.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/scroll-lane.js",
      "overlay/mods/back-and-forward/scroll-lane.js",
      "overlay/mods/browser-annotator/scroll-lane.js",
      "overlay/mods/docview/scroll-lane.js",
      "overlay/mods/file-editor/scroll-lane.js",
      "overlay/mods/file-explorer/scroll-lane.js",
      "overlay/mods/git-diff/scroll-lane.js",
      "overlay/mods/git-panel/scroll-lane.js",
      "overlay/mods/go-to-file/scroll-lane.js",
      "overlay/mods/mark-agents-unread/scroll-lane.js",
      "overlay/mods/powertools-settings/scroll-lane.js",
      "overlay/mods/project-search/scroll-lane.js",
      "overlay/mods/prompt-manager/scroll-lane.js",
      "overlay/mods/quick-actions/scroll-lane.js",
      "overlay/mods/scheduler/scroll-lane.js",
      "overlay/mods/session-manager/scroll-lane.js",
      "overlay/mods/side-names/scroll-lane.js",
      "overlay/mods/tabs-names/scroll-lane.js",
      "overlay/mods/workbench-new-menu/scroll-lane.js",
    ],
  },
  {
    name: "agent-state.js",
    source: "overlay/mods/session-manager/agent-state.js",
    mirrors: [
      "overlay/mods/mark-agents-unread/agent-state.js",
      "overlay/mods/spaces-sidebar/agent-state.js",
      "overlay/mods/hide-names/agent-state.js",
      "overlay/mods/tabs-names/agent-state.js",
    ],
  },
  {
    name: "agent-draft.js",
    source: "overlay/mods/session-manager/agent-draft.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/agent-draft.js",
      "overlay/mods/pane-names/agent-draft.js",
      "overlay/mods/spaces-sidebar/agent-draft.js",
      "overlay/mods/tabs-names/agent-draft.js",
    ],
  },
  {
    name: "link-router.js",
    source: "overlay/mods/file-editor/link-router.js",
    mirrors: [
      "overlay/mods/docview/link-router.js",
      "overlay/mods/editor-links/link-router.js",
      "overlay/mods/git-panel/link-router.js",
      "overlay/mods/spaces-sidebar/link-router.js",
    ],
  },
  {
    name: "link-target.js",
    source: "overlay/mods/file-editor/link-target.js",
    mirrors: [
      "overlay/mods/docview/link-target.js",
      "overlay/mods/editor-links/link-target.js",
      "overlay/mods/git-panel/link-target.js",
    ],
  },
  {
    name: "link-scan.js",
    source: "overlay/mods/file-editor/link-scan.js",
    mirrors: [
      "overlay/mods/docview/link-scan.js",
      "overlay/mods/git-panel/link-scan.js",
    ],
  },
  {
    name: "open-command.js",
    source: "overlay/mods/file-editor/open-command.js",
    mirrors: [
      "overlay/mods/docview/open-command.js",
      "overlay/mods/editor-links/open-command.js",
      "overlay/mods/git-panel/open-command.js",
      "overlay/mods/spaces-sidebar/open-command.js",
      "overlay/mods/web-viewer/open-command.js",
    ],
  },
  {
    name: "host-files.js",
    source: "overlay/mods/web-viewer/host-files.js",
    mirrors: ["overlay/mods/file-editor/host-files.js"],
  },
  {
    name: "port-tunnel.js",
    source: "overlay/mods/web-viewer/port-tunnel.js",
    mirrors: [
      "overlay/mods/editor-links/port-tunnel.js",
      "overlay/mods/spaces-sidebar/port-tunnel.js",
    ],
  },
  {
    name: "open-port.js",
    source: "overlay/mods/spaces-sidebar/open-port.js",
    mirrors: ["overlay/mods/editor-links/open-port.js"],
  },
  {
    name: "leave-guard.js",
    source: "overlay/mods/prompt-manager/leave-guard.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/leave-guard.js",
      "overlay/mods/git-diff/leave-guard.js",
      "overlay/mods/powertools-settings/leave-guard.js",
      "overlay/mods/quick-actions/leave-guard.js",
      "overlay/mods/scheduler/leave-guard.js",
    ],
  },
  {
    name: "turn-ask.js",
    source: "overlay/mods/git-diff/turn-ask.js",
    mirrors: ["overlay/mods/agent-orchestrator/turn-ask.js"],
  },
  {
    name: "app-config.js",
    source: "overlay/mods/powertools-settings/app-config.js",
    mirrors: [
      "overlay/mods/file-explorer/app-config.js",
      "overlay/mods/project-search/app-config.js",
      "overlay/mods/spaces-sidebar/app-config.js",
    ],
  },
  {
    name: "docview-core",
    source: "overlay/mods/docview/core.js",
    mirrors: [
      "overlay/mods/file-editor/docview-core.js",
    ],
  },
  {
    name: "markdown-normalize.js",
    source: "overlay/mods/file-editor/markdown-normalize.js",
    mirrors: [
      "overlay/mods/docview/markdown-normalize.js",
    ],
  },
  {
    name: "docview-engine",
    source: "overlay/mods/docview/engine.js",
    mirrors: [
      "overlay/mods/file-editor/docview-engine.js",
    ],
    transform: (buf) => Buffer.from(buf.toString("utf8").replace('from "./core.js";', 'from "./docview-core.js";'), "utf8"),
  },
  {
    name: "git-guard.js",
    source: "overlay/mods/git-panel/git-guard.js",
    mirrors: [
      "overlay/mods/git-diff/git-guard.js",
    ],
  },
  {
    name: "worktree-loss.js",
    source: "overlay/mods/agent-orchestrator/worktree-loss.js",
    mirrors: [
      "overlay/mods/git-panel/worktree-loss.js",
    ],
  },
  {
    name: "pr-store.js",
    source: "overlay/mods/git-panel/pr-store.js",
    mirrors: [
      "overlay/mods/git-diff/pr-store.js",
    ],
  },
  {
    name: "agent-targets.js",
    source: "overlay/mods/git-diff/agent-targets.js",
    mirrors: [
      "overlay/mods/git-panel/agent-targets.js",
    ],
  },
  {
    name: "agent-send.mjs",
    source: "overlay/mods/agent-orchestrator/agent-send.mjs",
    mirrors: [
      "overlay/mods/browser-annotator/agent-send.mjs",
      "overlay/mods/git-diff/agent-send.mjs",
      "overlay/mods/git-panel/agent-send.mjs",
      "overlay/mods/scheduler/agent-send.mjs",
    ],
  },
  {
    name: "send-to-agent.js",
    source: "overlay/mods/agent-orchestrator/send-to-agent.js",
    mirrors: [
      "overlay/mods/git-diff/send-to-agent.js",
      "overlay/mods/git-panel/send-to-agent.js",
    ],
  },
  {
    name: "limit-read.js",
    source: "overlay/mods/agent-usage/limit-read.js",
    mirrors: ["overlay/mods/agent-orchestrator/limit-read.js"],
  },
  {
    name: "platform-runtime.js",
    source: "overlay/mods/file-editor/platform-runtime.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/platform-runtime.js",
      "overlay/mods/agent-usage/platform-runtime.js",
      "overlay/mods/browser-annotator/platform-runtime.js",
      "overlay/mods/docview/platform-runtime.js",
      "overlay/mods/editor-links/platform-runtime.js",
      "overlay/mods/file-explorer/platform-runtime.js",
      "overlay/mods/git-diff/platform-runtime.js",
      "overlay/mods/git-panel/platform-runtime.js",
      "overlay/mods/go-to-file/platform-runtime.js",
      "overlay/mods/pane-names/platform-runtime.js",
      "overlay/mods/powertools-settings/platform-runtime.js",
      "overlay/mods/project-search/platform-runtime.js",
      "overlay/mods/prompt-manager/platform-runtime.js",
      "overlay/mods/scheduler/platform-runtime.js",
      "overlay/mods/session-manager/platform-runtime.js",
      "overlay/mods/spaces-sidebar/platform-runtime.js",
      "overlay/mods/web-viewer/platform-runtime.js",
    ],
  },
  {
    name: "muted-agents.js",
    source: "overlay/mods/spaces-sidebar/muted-agents.js",
    mirrors: [
      "overlay/mods/mark-agents-unread/muted-agents.js",
      "overlay/mods/toast-names/muted-agents.js",
    ],
  },
  {
    name: "machine-meta.js",
    source: "overlay/mods/spaces-sidebar/machine-meta.js",
    mirrors: ["overlay/mods/mark-agents-unread/machine-meta.js"],
  },
  {
    name: "session-name.js",
    source: "overlay/mods/spaces-sidebar/session-name.js",
    mirrors: ["overlay/mods/machine-add-isolated/session-name.js"],
  },
  {
    name: "daemon-fetch.js",
    source: "overlay/mods/file-editor/daemon-fetch.js",
    mirrors: [
      "overlay/mods/browser-annotator/daemon-fetch.js",
      "overlay/mods/docview/daemon-fetch.js",
      "overlay/mods/file-explorer/daemon-fetch.js",
      "overlay/mods/pane-names/daemon-fetch.js",
      "overlay/mods/scheduler/daemon-fetch.js",
      "overlay/mods/spaces-sidebar/daemon-fetch.js",
    ],
  },
  {
    name: "tool-bin.js",
    source: "overlay/mods/file-editor/tool-bin.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/tool-bin.js",
      "overlay/mods/docview/tool-bin.js",
      "overlay/mods/git-diff/tool-bin.js",
      "overlay/mods/git-panel/tool-bin.js",
      "overlay/mods/prompt-manager/tool-bin.js",
    ],
  },
  {
    name: "paths.js",
    source: "overlay/mods/file-editor/paths.js",
    mirrors: [
      "overlay/mods/agent-orchestrator/paths.js",
      "overlay/mods/docview/paths.js",
      "overlay/mods/file-explorer/paths.js",
      "overlay/mods/git-diff/paths.js",
      "overlay/mods/git-panel/paths.js",
      "overlay/mods/go-to-file/paths.js",
      "overlay/mods/pane-names/paths.js",
      "overlay/mods/project-search/paths.js",
      "overlay/mods/scheduler/paths.js",
      "overlay/mods/spaces-sidebar/paths.js",
    ],
  },
  {
    name: "open-external.js",
    source: "overlay/mods/file-editor/open-external.js",
    mirrors: [
      "overlay/mods/docview/open-external.js",
      "overlay/mods/editor-links/open-external.js",
      "overlay/mods/file-explorer/open-external.js",
      "overlay/mods/git-panel/open-external.js",
      "overlay/mods/go-to-file/open-external.js",
      "overlay/mods/pane-names/open-external.js",
      "overlay/mods/project-search/open-external.js",
    ],
  },
  {
    name: "overlay-guard.js",
    source: "overlay/mods/web-viewer/overlay-guard.js",
    mirrors: [
      "overlay/mods/agent-usage/overlay-guard.js",
      "overlay/mods/back-and-forward/overlay-guard.js",
      "overlay/mods/browser-annotator/overlay-guard.js",
      "overlay/mods/file-editor/overlay-guard.js",
      "overlay/mods/file-explorer/overlay-guard.js",
      "overlay/mods/git-panel/overlay-guard.js",
      "overlay/mods/hopback/overlay-guard.js",
      "overlay/mods/hopback-continue/overlay-guard.js",
      "overlay/mods/machine-add-isolated/overlay-guard.js",
      "overlay/mods/mark-agents-unread/overlay-guard.js",
      "overlay/mods/menu-names/overlay-guard.js",
      "overlay/mods/pane-names/overlay-guard.js",
      "overlay/mods/powertools-settings/overlay-guard.js",
      "overlay/mods/project-search/overlay-guard.js",
      "overlay/mods/quick-actions/overlay-guard.js",
      "overlay/mods/side-names/overlay-guard.js",
      "overlay/mods/spaces-sidebar/overlay-guard.js",
      "overlay/mods/tabs-names/overlay-guard.js",
      "overlay/mods/workbench-new-menu/overlay-guard.js",
    ],
  },
  {
    name: "session-ref.js",
    source: "overlay/mods/session-manager/session-ref.js",
    mirrors: [
      "overlay/mods/mark-agents-unread/session-ref.js",
      "overlay/mods/pane-names/session-ref.js",
      "overlay/mods/scheduler/session-ref.js",
    ],
  },
  {
    name: "session-text.js",
    source: "overlay/mods/session-manager/session-text.js",
    mirrors: [
      "overlay/mods/mark-agents-unread/session-text.js",
      "overlay/mods/pane-names/session-text.js",
    ],
  },
  {
    name: "sidebar.js",
    source: "overlay/mods/tabs-names/sidebar.js",
    mirrors: ["overlay/mods/side-names/sidebar.js"],
  },
  {
    name: "lib.js",
    source: "overlay/mods/hopback/lib.js",
    mirrors: ["overlay/mods/hopback-continue/lib.js"],
  },
  {
    name: "models.js",
    source: "overlay/mods/git-panel/models.js",
    mirrors: ["overlay/mods/scheduler/models.js"],
  },
  {
    name: "shortcut.js",
    source: "overlay/mods/file-editor/shortcut.js",
    mirrors: [
      "overlay/mods/file-explorer/shortcut.js",
      "overlay/mods/mark-agents-unread/shortcut.js",
      "overlay/mods/spaces-sidebar/shortcut.js",
    ],
  },
  {
    name: "remote.js",
    source: "overlay/mods/file-editor/remote.js",
    mirrors: ["overlay/mods/project-search/remote.js"],
  },
  {
    name: "fieldkeys.js",
    source: "overlay/mods/file-editor/fieldkeys.js",
    mirrors: [
      "overlay/mods/go-to-file/fieldkeys.js",
      "overlay/mods/project-search/fieldkeys.js",
    ],
  },
  {
    name: "external-apps.js",
    source: "overlay/mods/file-explorer/external-apps.js",
    mirrors: [
      "overlay/mods/project-search/external-apps.js",
      "overlay/mods/spaces-sidebar/external-apps.js",
    ],
  },
  {
    name: "alias.js",
    source: "overlay/mods/spaces-sidebar/alias.js",
    mirrors: [
      "overlay/mods/agent-usage/alias.js",
      "overlay/mods/back-and-forward/alias.js",
      "overlay/mods/hide-names/alias.js",
      "overlay/mods/mark-agents-unread/alias.js",
      "overlay/mods/pane-names/alias.js",
      "overlay/mods/side-names/alias.js",
      "overlay/mods/tabs-names/alias.js",
      "overlay/mods/toast-names/alias.js",
    ],
  },
  {
    name: "web-panel-guard.js",
    source: "overlay/mods/web-viewer/web-panel-guard.js",
    mirrors: [
      "overlay/mods/file-editor/web-panel-guard.js",
      "overlay/mods/tabs-names/web-panel-guard.js",
    ],
  },
  {
    name: "backdrop-core.js",
    source: "overlay/mods/web-viewer/backdrop-core.js",
    mirrors: [
      "overlay/mods/file-editor/backdrop-core.js",
    ],
  },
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
    const rawBuf = fs.readFileSync(srcPath);
    const expectedBuf = typeof group.transform === "function" ? group.transform(rawBuf) : rawBuf;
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
    const rawBuf = fs.readFileSync(path.join(root, group.source));
    const expectedBuf = typeof group.transform === "function" ? group.transform(rawBuf) : rawBuf;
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
