import { dirname, resolve } from "path";
import * as previewMod from "./preview.js";
import { discard, format, markdownImageStamps, readMarkdownImage } from "./preview.js";
import { MERMAID_MAX_BLOCKS, classifyMermaidError, hashMermaidDiagram } from "./mermaid-core.js";

const documents = new WeakMap();
const running = new WeakMap();
const mermaidDocs = new WeakMap();
const mermaidRunning = new WeakMap();
const CONCURRENT_IMAGES = 6;
const CONCURRENT_MERMAID = 2;
const MAX_IMAGES = 32;
const TIMEOUT_ERROR = "Image preview timed out";
const MERMAID_TIMEOUT_MS = 25000;

function imagePath(folder, path) {
  if (!path || /[\0\r\n]/.test(path) || path.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(path)) return null;
  return resolve(folder, path);
}

function unchanged(state) {
  return documents.get(state.doc) === state && state.machine === (state.doc.on ?? null)
    && state.folder === dirname(state.doc.path);
}

async function discardAll(dirs) {
  await Promise.all(dirs.map(dir => discard(dir)));
}

function nextEntry(state) {
  while (state.queueHead < state.queue.length) {
    const entry = state.queue[state.queueHead++];
    if (state.entries.get(entry.path) === entry) return entry;
  }
  state.queue = [];
  state.queueHead = 0;
  return null;
}

function pump(state, cx) {
  const doc = state.doc;
  while (unchanged(state) && (running.get(doc) ?? 0) < CONCURRENT_IMAGES) {
    const entry = nextEntry(state);
    if (!entry) break;
    running.set(doc, (running.get(doc) ?? 0) + 1);
    const active = () => unchanged(state) && state.entries.get(entry.path) === entry;
    const limit = state.machine ? 45000 : 20000;
    const deadline = performance.now() + limit;
    let timedOut = false;
    const expired = () => timedOut || performance.now() >= deadline;
    const current = () => active() && !expired();
    const timer = cx.timer.after(limit, cx => {
      timedOut = true;
      if (!active()) return;
      entry.error = TIMEOUT_ERROR;
      cx.notify();
    });
    const settled = new Promise(done => {
      // Let a copy already staging finish its cleanup when the owning pane closes.
      cx.spawn(async cx => {
        try {
          await cx.sleep(0);
          const media = current() ? await readMarkdownImage(state.folder, entry.path, state.machine, current, deadline, entry.key) : null;
          if (current()) entry.media = media;
          else if (media?.dir) await discard(media.dir);
        } catch (error) {
          if (current()) entry.error = String(error?.message ?? error);
        } finally {
          timer.cancel();
          if (active() && !entry.media && expired()) entry.error = TIMEOUT_ERROR;
          running.set(doc, running.get(doc) - 1);
          done();
        }
      }, { owner: null });
    });
    cx.spawn(async cx => {
      await settled;
      await cx.sleep(0);
      const latest = documents.get(doc);
      if (!latest || !unchanged(latest)) return;
      cx.notify();
      pump(latest, cx);
    });
  }
}

function removeEntries(state, keep) {
  const dirs = [];
  for (const [absolute, entry] of state.entries) {
    if (keep.has(absolute)) continue;
    state.entries.delete(absolute);
    if (entry.media?.dir) dirs.push(entry.media.dir);
  }
  return dirs;
}

function checkSources(state, cx) {
  if (state.checking) return;
  state.checking = true;
  cx.spawn(async cx => {
    try {
      // If the draft or an explicit reload changes the list mid-check, read the new list.
      while (unchanged(state)) {
        const sources = state.sources, paths = [...sources];
        if (!paths.length) return;
        const keys = await markdownImageStamps(state.folder, paths, state.machine).catch(() => null);
        if (!unchanged(state)) return;
        if (state.sources !== sources) continue;
        const oldDirs = [];
        for (const [index, path] of paths.entries()) {
          const previous = state.entries.get(path);
          if (previous && (!keys || previous.key === keys[index])) continue;
          if (previous?.media?.dir) oldDirs.push(previous.media.dir);
          const entry = { path, key: keys?.[index], media: null, error: null };
          state.entries.set(path, entry);
          state.queue.push(entry);
        }
        pump(state, cx);
        if (oldDirs.length) cx.spawn(async () => { await discardAll(oldDirs); }, { owner: null });
        return;
      }
    } finally { state.checking = false; }
  });
}

export function prepareMedia(doc, paths, cx, mode) {
  const folder = dirname(doc.path);
  const machine = doc.on ?? null;
  let state = documents.get(doc);
  const clear = [];
  if (!state || state.folder !== folder || state.machine !== machine) {
    if (state) clear.push(...removeEntries(state, new Set()));
    state = { doc, folder, machine, sources: new Set(), entries: new Map(), queue: [], queueHead: 0 };
    documents.set(doc, state);
  }

  const references = new Map();
  for (const path of paths) {
    if (typeof path === "string") references.set(path, imagePath(folder, path));
  }
  const files = new Set([...references.values()].filter(path => path && format(path) === "image"));
  const sources = new Set([...files].slice(0, MAX_IMAGES));
  state.references = references;
  const changed = sources.size !== state.sources.size || [...sources].some(path => !state.sources.has(path));
  if (changed || mode === "reload") {
    clear.push(...removeEntries(state, mode === "reload" ? new Set() : sources));
    state.sources = sources;
  }
  if (clear.length) cx.spawn(async cx => { await cx.sleep(0); await discardAll(clear); }, { owner: null });
  if (changed || mode) checkSources(state, cx);
}

export function mediaFor(doc, path) {
  const state = documents.get(doc);
  if (!state || !unchanged(state) || !state.references.has(path)) return null;
  const absolute = state.references.get(path);
  if (!absolute) return { error: "Use a path relative to this document for inline images.", retryable: false };
  if (format(absolute) !== "image") return { error: "Only raster files can be previewed inline.", retryable: false };
  const entry = state.entries.get(absolute);
  if (!state.sources.has(absolute)) return { error: `Only the first ${MAX_IMAGES} distinct images are loaded inline.`, retryable: false };
  if (!entry) return null;
  if (entry.error) return { error: entry.error, retryable: true };
  if (!entry.media) return null;
  const { asset, width, height, displayWidth, displayHeight } = entry.media;
  return { asset, width, height, displayWidth, displayHeight };
}

export function retryMedia(doc, path, cx) {
  const state = documents.get(doc);
  if (!state || !unchanged(state)) return;
  const entry = state.entries.get(state.references.get(path));
  if (!entry?.error) return;
  const retry = { ...entry, media: null, error: null };
  state.entries.set(retry.path, retry);
  state.queue.push(retry);
  pump(state, cx);
}

export async function closeMedia(doc, renderContext) {
  const state = documents.get(doc);
  if (!state) return;
  documents.delete(doc);
  state.queue = [];
  state.references.clear();
  const dirs = removeEntries(state, new Set());
  if (!dirs.length) return;
  if (renderContext) {
    // Capture the old directories now. A later preview can own this document again.
    renderContext.spawn(async cx => { await cx.sleep(0); await discardAll(dirs); }, { owner: null });
  } else {
    await discardAll(dirs);
  }
}

function unchangedMermaid(state, gen) {
  return mermaidDocs.get(state.doc) === state && state.gen === gen;
}

function nextMermaidEntry(state) {
  while (state.queueHead < state.queue.length) {
    const entry = state.queue[state.queueHead++];
    if (state.entries.get(entry.hash) === entry) return entry;
  }
  state.queue = [];
  state.queueHead = 0;
  return null;
}

function pumpMermaid(state, cx) {
  const doc = state.doc;
  const gen = state.gen;
  while (unchangedMermaid(state, gen) && (mermaidRunning.get(doc) ?? 0) < CONCURRENT_MERMAID) {
    const entry = nextMermaidEntry(state);
    if (!entry) break;
    mermaidRunning.set(doc, (mermaidRunning.get(doc) ?? 0) + 1);
    const active = () => unchangedMermaid(state, gen) && state.entries.get(entry.hash) === entry;
    let timedOut = false;
    const timer = cx.timer.after(MERMAID_TIMEOUT_MS, (cx) => {
      timedOut = true;
      if (!active()) return;
      entry.loading = false;
      entry.error = classifyMermaidError("Mermaid render timed out");
      entry.syntaxError = false;
      entry.retryable = true;
      cx.notify();
    });
    const settled = new Promise((done) => {
      cx.spawn(async (cx) => {
        try {
          await cx.sleep(0);
          if (!active() || timedOut) return;
          if (typeof previewMod.renderMermaidDiagram !== "function") {
            entry.loading = false;
            entry.error = classifyMermaidError("Mermaid renderer unavailable");
            entry.retryable = true;
            return;
          }
          const res = await previewMod.renderMermaidDiagram(entry.code, {
            dark: state.dark,
            key: entry.hash,
            sleepFn: (ms) => cx.sleep(ms),
            force: Boolean(entry.force),
          });
          if (!active() || timedOut) return;
          entry.loading = false;
          if (res?.ok && res.asset) {
            entry.media = {
              file: res.file,
              asset: res.asset,
              width: res.width,
              height: res.height,
              displayWidth: res.displayWidth,
              displayHeight: res.displayHeight,
            };
            entry.error = null;
            entry.syntaxError = false;
            entry.retryable = false;
          } else {
            entry.media = null;
            entry.error = classifyMermaidError(res);
            entry.syntaxError = Boolean(res?.syntaxError);
            entry.retryable = !res?.syntaxError;
          }
        } catch (err) {
          if (active() && !timedOut) {
            entry.loading = false;
            entry.media = null;
            entry.error = classifyMermaidError(err);
            entry.syntaxError = false;
            entry.retryable = true;
          }
        } finally {
          timer.cancel();
          mermaidRunning.set(doc, Math.max(0, (mermaidRunning.get(doc) ?? 1) - 1));
          done();
        }
      }, { owner: null });
    });
    cx.spawn(async (cx) => {
      await settled;
      await cx.sleep(0);
      const latest = mermaidDocs.get(doc);
      if (!latest || !unchangedMermaid(latest, latest.gen)) return;
      cx.notify();
      pumpMermaid(latest, cx);
    });
  }
}

export function prepareMermaid(doc, blocks, dark, cx, mode) {
  const isDark = Boolean(dark);
  const list = Array.isArray(blocks) ? blocks.filter((b) => b && b.type === "mermaid" && typeof b.code === "string" && b.code.trim()) : [];
  let state = mermaidDocs.get(doc);
  if (!state) {
    state = { doc, dark: isDark, gen: 1, sources: new Map(), entries: new Map(), queue: [], queueHead: 0 };
    mermaidDocs.set(doc, state);
  }
  const themeChanged = state.dark !== isDark;
  const forceReload = mode === "reload";
  if (themeChanged || forceReload) {
    state.dark = isDark;
    state.gen++;
    state.entries.clear();
    state.queue = [];
    state.queueHead = 0;
  }
  const nextSources = new Map();
  for (const block of list) {
    if (nextSources.size >= MERMAID_MAX_BLOCKS) break;
    const hash = hashMermaidDiagram(block.code, { dark: isDark });
    if (!nextSources.has(hash)) nextSources.set(hash, block.code);
  }
  state.sources = nextSources;
  for (const key of [...state.entries.keys()]) {
    if (!nextSources.has(key)) state.entries.delete(key);
  }
  let enqueued = false;
  for (const [hash, code] of nextSources.entries()) {
    if (state.entries.has(hash)) continue;
    const entry = { hash, code, loading: true, media: null, error: null, syntaxError: false, retryable: true, force: forceReload };
    state.entries.set(hash, entry);
    state.queue.push(entry);
    enqueued = true;
  }
  if (enqueued) pumpMermaid(state, cx);
}

export function mermaidFor(doc, hash) {
  const state = mermaidDocs.get(doc);
  if (!state || !state.entries.has(hash)) return null;
  const entry = state.entries.get(hash);
  if (!entry) return null;
  if (entry.media) return { status: "ready", ...entry.media };
  if (entry.error) {
    return {
      status: "error",
      error: entry.error,
      syntaxError: Boolean(entry.syntaxError),
      retryable: entry.retryable !== false,
    };
  }
  return { status: "loading" };
}

export function retryMermaid(doc, hash, cx) {
  const state = mermaidDocs.get(doc);
  if (!state || mermaidDocs.get(doc) !== state) return;
  const prev = state.entries.get(hash);
  if (!prev) return;
  const retry = { hash, code: prev.code, loading: true, media: null, error: null, syntaxError: false, retryable: true, force: true };
  state.entries.set(hash, retry);
  state.queue.push(retry);
  cx.notify();
  pumpMermaid(state, cx);
}

export function closeMermaid(doc) {
  const state = mermaidDocs.get(doc);
  if (!state) return;
  state.gen++;
  state.queue = [];
  state.queueHead = 0;
  state.entries.clear();
  state.sources.clear();
  mermaidDocs.delete(doc);
}
