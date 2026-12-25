// Self-contained Shadow-DOM Annotator Overlay v7 injected on-demand via CDP Runtime.addBinding.
// It runs in a script world of its own (WKContentWorld, CDP isolated world): it can send text to a terminal, a page must not.
// Invariants:
// - Zero inline style="..." HTML attrs (100% adoptedStyleSheets classes -> zero nonce-CSP violations)
// - Zero passive:false wheel/mousemove/click listeners & zero iframe MutationObserver when closed/idle
// - Strict DOM + listener singleton & anti-downgrade guard

export const OVERLAY_VERSION = 11;

const SHARED_CSS_SEL = `function cssSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    const esc = (s) => (window.CSS?.escape ? CSS.escape(s) : s);
    if (el.id) return "#" + esc(el.id);
    const parts = [];
    for (let cur = el; cur && cur.nodeType === 1 && parts.length < 5; cur = cur.parentElement) {
      if (cur.id) { parts.unshift("#" + esc(cur.id)); break; }
      let seg = cur.tagName.toLowerCase();
      const cls = [...(cur.classList || [])].filter((c) => c && !/^(hover|focus|active)$/.test(c)).slice(0, 2);
      if (cls.length) seg += "." + cls.map(esc).join(".");
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.tagName === cur.tagName);
        if (same.length > 1) seg += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
    }
    return parts.join(" > ");
  }`;

// The one script that runs in the page's own world: React and Vue names hang on objects that only that world can see.
export const COMPONENT_NAME_SCRIPT = `(() => {
  if (window.__herdrComponentName) return;
  window.__herdrComponentName = true;
  function componentName(el) {
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
        for (let f = el[k], i = 0; i < 8 && f; i++, f = f.return) {
          const n = f.type?.displayName || f.type?.name;
          if (n && /^[A-Z]/.test(n)) return n;
        }
      }
      if (k === "__vueParentComponent") return el[k]?.type?.name || el[k]?.type?.__name || "";
    }
    return "";
  }
  window.addEventListener("__herdrComponentName", (ev) => {
    const el = ev.composedPath()[0], name = componentName(el);
    if (name) el.setAttribute("data-herdr-component", name);
  }, true);
})();`;

export const OVERLAY_SCRIPT = `(() => {
  const VERSION = ${OVERLAY_VERSION};
  const HOST_ID = "__herdr_annotator_host";
  if (window !== window.top) {
    try { window.__herdrAnnotatorCleanup?.(); } catch {}
    try { document.querySelectorAll("#" + HOST_ID).forEach((el) => el.remove()); } catch {}
    return "child-frame-skip";
  }
  if ((window.__herdrAnnotatorMountedVersion || 0) > VERSION) return "newer-version-mounted";
  if (window.__herdrAnnotatorMountedVersion === VERSION && document.querySelectorAll("#" + HOST_ID).length === 1) return "already-loaded";

  const CSS_TEXT = \`
    :host { all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif !important; font-size: 13px !important; line-height: 1.4 !important; color: #0f172a !important; text-align: left !important; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; }
    .is-hidden { display: none; }
    .flex-1 { flex: 1; }
    .flex-none { flex: 0 0 auto; }
    .sb { justify-content: space-between; }
    .title-el { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .meta-el { font-size: 11px; color: #475569; word-break: break-all; }
    .sel-el { font-size: 10.5px; color: #475569; word-break: break-all; }
    .hover-box { position: fixed; pointer-events: none; border: 2px solid #2563eb; background: rgba(37,99,235,0.10); border-radius: 4px; transition: all 35ms ease-out; display: none; }
    .hover-tag { position: absolute; top: -22px; left: 0; background: #0f172a; color: #fff; font-size: 11px; padding: 2px 6px; border-radius: 4px; white-space: nowrap; max-width: 340px; overflow: hidden; text-overflow: ellipsis; }
    .pins { display: none; }
    .pin { position: fixed; pointer-events: auto; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 11px; background: #ef4444; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; box-shadow: 0 2px 8px rgba(0,0,0,0.28); cursor: pointer; border: 2px solid #fff; }
    .panel { position: fixed; top: 14px; right: 14px; width: 344px; max-height: calc(100vh - 28px); pointer-events: auto; flex-direction: column; background: #ffffff; color: #0f172a; border: 1px solid #cbd5e1; border-radius: 12px; box-shadow: 0 12px 32px rgba(15,23,42,0.18); overflow: hidden; display: none; }
    .phead { padding: 9px 11px; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center; justify-content: space-between; font-weight: 600; font-size: 12.5px; background: #f8fafc; gap: 6px; }
    .pmode { padding: 7px 10px; border-bottom: 1px solid #e2e8f0; display: flex; align-items: center; gap: 6px; background: #ffffff; }
    .row { display: flex; align-items: center; gap: 5px; }
    .plist, .hlist { overflow: auto; padding: 8px; flex-direction: column; gap: 8px; max-height: 360px; }
    .plist { display: flex; }
    .hlist { display: none; }
    .card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px; background: #f8fafc; display: flex; flex-direction: column; gap: 5px; }
    .card textarea { width: 100%; min-height: 46px; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px; font-size: 12px; resize: vertical; background: #fff; color: #0f172a; }
    .pfoot { padding: 9px 10px; border-top: 1px solid #e2e8f0; display: flex; flex-direction: column; gap: 6px; background: #f8fafc; }
    .pfoot select, .pfoot textarea { width: 100%; border: 1px solid #cbd5e1; border-radius: 6px; padding: 6px 8px; font-size: 12px; background: #fff; color: #0f172a; }
    .btn { border: 1px solid #e2e8f0; background: #f8fafc; color: #0f172a; padding: 5px 9px; border-radius: 7px; cursor: pointer; font-size: 12px; font-weight: 500; white-space: nowrap; }
    .btn:hover { background: #e2e8f0; }
    .btn.sm { padding: 3px 7px; font-size: 11px; }
    .btn.on { background: #2563eb; color: #fff; border-color: #2563eb; }
    .btn.primary { background: #0f172a; color: #fff; border-color: #0f172a; }
    .btn.danger { color: #dc2626; }
    .vtab { border: none; background: transparent; color: #64748b; padding: 3px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 600; }
    .vtab.on { background: #e2e8f0; color: #0f172a; }
    .status { font-size: 11px; color: #2563eb; min-height: 14px; padding: 0 10px 8px; background: #f8fafc; }
    .empty { font-size: 12px; color: #64748b; padding: 10px 4px; text-align: center; }
    .canvas-wrap { position: fixed; inset: 0; pointer-events: auto; background: rgba(15,23,42,0.72); align-items: center; justify-content: center; flex-direction: column; gap: 10px; display: none; }
    .canvas-bar { display: flex; gap: 6px; background: #fff; padding: 6px 10px; border-radius: 10px; align-items: center; box-shadow: 0 6px 20px rgba(0,0,0,0.22); }
    .color-pick { width: 28px; height: 26px; border: none; cursor: pointer; }
    .canvas-stage { position: relative; display: inline-flex; }
    canvas { max-width: 92vw; max-height: 80vh; border: 2px solid #fff; border-radius: 8px; background: #fff; cursor: crosshair; }
    .text-pop { position: absolute; background: #fff; border: 1px solid #2563eb; border-radius: 6px; padding: 4px 6px; box-shadow: 0 4px 14px rgba(0,0,0,0.2); display: none; gap: 4px; align-items: center; }
    .text-pop input { border: none; outline: none; font-size: 13px; width: 170px; color: #0f172a; }
  \`;

  const state = {
    open: false, hidden: false, canvasOpen: false, view: "annotate", mode: "inspect",
    tool: "rect", color: "#ef4444", annotations: [], history: [], agents: [],
    selectedAgent: "", screenshotDataUrl: "", drawings: [], drawingNow: null, submitting: false, pendingTextPt: null,
    dropped: [], // what 删除 and 清空 took away, for 撤销
  };

  let reqSeq = 0;
  const pending = new Map();
  window.__herdrAnnotatorReply = (raw) => {
    try {
      const msg = typeof raw === "string" ? JSON.parse(raw) : raw;
      const p = pending.get(msg.reqId);
      if (!p) return;
      pending.delete(msg.reqId);
      msg.error ? p.rej(new Error(msg.error)) : p.res(msg.data);
    } catch {}
  };
  const callHost = (action, payload = {}) => new Promise((res, rej) => {
    if (typeof window.__herdrAnnotatorBridge !== "function") return rej(new Error("Herdr CDP bridge unavailable"));
    const reqId = "r" + (++reqSeq);
    pending.set(reqId, { res, rej });
    window.__herdrAnnotatorBridge(JSON.stringify({ reqId, action, payload }));
    setTimeout(() => { if (pending.has(reqId)) { pending.delete(reqId); rej(new Error("Bridge timeout")); } }, 45000);
  });

  ${SHARED_CSS_SEL}

  function detectComponent(el) {
    if (!el) return "";
    el.dispatchEvent(new Event("__herdrComponentName", { composed: true }));
    const name = el.getAttribute("data-herdr-component");
    el.removeAttribute("data-herdr-component");
    return name || el.getAttribute("data-component") || el.getAttribute("data-testid") || "";
  }

  function deepElementFromPoint(rootDoc, x, y, ignoreEl) {
    let doc = rootDoc, cx = x, cy = y, offX = 0, offY = 0;
    const prefix = [];
    for (let depth = 0; depth < 8; depth++) {
      let el = null;
      try { el = doc.elementFromPoint(cx, cy); } catch { break; }
      if (!el || el === ignoreEl) return null;
      while (el?.shadowRoot) {
        let inner = null;
        try { inner = el.shadowRoot.elementFromPoint(cx, cy); } catch {}
        if (!inner || inner === el || inner === ignoreEl) break;
        prefix.push(cssSelector(el));
        el = inner;
      }
      if (el.tagName === "IFRAME") {
        let subDoc = null;
        try { subDoc = el.contentDocument; } catch {}
        const fr = el.getBoundingClientRect();
        if (!subDoc) return { el, rect: { left: fr.left + offX, top: fr.top + offY, width: fr.width, height: fr.height }, prefix: prefix.join(" >> "), opaqueIframe: true };
        prefix.push(cssSelector(el));
        offX += fr.left; offY += fr.top; cx -= fr.left; cy -= fr.top; doc = subDoc;
        continue;
      }
      const r = el.getBoundingClientRect();
      return { el, rect: { left: r.left + offX, top: r.top + offY, width: r.width, height: r.height }, prefix: prefix.join(" >> "), offX, offY, opaqueIframe: false };
    }
    return null;
  }

  function buildElementPayload(el, rect, prefix = "") {
    const cs = (el.ownerDocument?.defaultView || window).getComputedStyle(el);
    const sel = cssSelector(el);
    return {
      kind: "element", selector: prefix ? prefix + " >> " + sel : sel,
      tag: el.tagName.toLowerCase(), id: el.id || "",
      classes: typeof el.className === "string" ? el.className : "",
      text: (el.innerText || el.textContent || "").trim().slice(0, 160),
      component: detectComponent(el),
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
      styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding, margin: cs.margin },
      outerHtml: (el.outerHTML || "").slice(0, 500), comment: "",
    };
  }

  function mount() {
    if (!document.documentElement) return false;
    if (window.__herdrAnnotatorMountedVersion === VERSION && document.querySelectorAll("#" + HOST_ID).length === 1) return true;
    try { window.__herdrAnnotatorSetVisibility?.("hide"); } catch {}
    try { window.__herdrAnnotatorCleanup?.(); } catch {}
    document.querySelectorAll("#" + HOST_ID).forEach((el) => el.remove());

    const ac = typeof AbortController === "function" ? new AbortController() : null;
    const sig = ac?.signal;
    let inspectAc = null;
    let iframeObserver = null;
    let iframeTimer = null;
    const detachInspect = () => {
      if (iframeTimer) { clearTimeout(iframeTimer); iframeTimer = null; }
      try { iframeObserver?.disconnect(); } catch {}
      iframeObserver = null;
      try { inspectAc?.abort(); } catch {}
      inspectAc = null;
    };
    window.__herdrAnnotatorCleanup = () => { detachInspect(); try { ac?.abort(); } catch {} };
    window.__herdrAnnotatorVersion = VERSION;
    window.__herdrAnnotatorMountedVersion = VERSION;
    window.__herdrAnnotatorLoaded = true;

    const host = document.createElement("div");
    host.id = HOST_ID;
    // Closed: the page shares this DOM, and could fill in the note and click 提交 by itself.
    const root = host.attachShadow({ mode: "closed" });

    let styled = false;
    try {
      if (typeof CSSStyleSheet === "function" && Array.isArray(root.adoptedStyleSheets)) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS_TEXT);
        root.adoptedStyleSheets = [sheet];
        styled = true;
      }
    } catch {}
    if (!styled) {
      const st = document.createElement("style");
      st.textContent = CSS_TEXT;
      root.appendChild(st);
    }

    const wrap = document.createElement("div");
    wrap.innerHTML = \`
      <div class="hover-box"><div class="hover-tag"></div></div>
      <div class="pins"></div>
      <div class="panel">
        <div class="phead">
          <div class="row">
            <button class="vtab on" data-view="annotate">标注 (<span class="cnt">0</span>)</button>
            <button class="vtab" data-view="history">历史</button>
          </div>
          <div class="row"><button class="btn sm danger" data-act="hide" title="关闭标注面板 (Esc / ⌥A)">关闭</button></div>
        </div>
        <div class="pmode">
          <button class="btn sm on flex-1" data-mode="inspect">🎯 选元素</button>
          <button class="btn sm flex-1" data-act="capture">✏️ 截图标注</button>
          <button class="btn sm flex-1" data-mode="idle">👆 浏览</button>
        </div>
        <div class="plist"><div class="empty">点击页面任意元素添加标注（↑↓ 切层级），或点击「截图标注」涂鸦。</div></div>
        <div class="hlist"></div>
        <div class="pfoot">
          <select class="agent-sel"><option value="">正在加载 Herdr Agent…</option></select>
          <textarea class="global-note" rows="2" placeholder="可选：补充整体修复要求…"></textarea>
          <div class="row">
            <button class="btn flex-none" data-act="clear">清空</button>
            <button class="btn flex-none undo-drop" data-act="undo-drop" hidden>↩ 撤销</button>
            <button class="btn primary flex-1" data-act="submit">🤖 提交给 Agent 修复</button>
          </div>
        </div>
        <div class="status"></div>
      </div>
      <div class="canvas-wrap">
        <div class="canvas-bar">
          <button class="btn on" data-tool="rect">▭ 矩形</button>
          <button class="btn" data-tool="arrow">↗ 箭头</button>
          <button class="btn" data-tool="pen">✎ 画笔</button>
          <button class="btn" data-tool="text">T 文字</button>
          <input type="color" class="color-pick" value="#ef4444"/>
          <button class="btn" data-act="undo-draw">撤销</button>
          <button class="btn primary" data-act="save-draw">✓ 保存截图标注</button>
          <button class="btn" data-act="cancel-draw">取消</button>
        </div>
        <div class="canvas-stage">
          <canvas class="draw-canvas"></canvas>
          <div class="text-pop">
            <input class="text-pop-input" placeholder="输入标注文字，回车确认…"/>
            <button class="btn sm primary" data-act="commit-text">确定</button>
            <button class="btn sm" data-act="cancel-text">取消</button>
          </div>
        </div>
      </div>
    \`;
    while (wrap.firstChild) root.appendChild(wrap.firstChild);
    document.documentElement.appendChild(host);

    const q = (s) => root.querySelector(s);
    const hoverBox = q(".hover-box"), hoverTag = q(".hover-tag"), pinsEl = q(".pins"), panelEl = q(".panel");
    const listEl = q(".plist"), histEl = q(".hlist"), footEl = q(".pfoot");
    const cntEl = q(".cnt"), agentSel = q(".agent-sel"), globalNote = q(".global-note"), statusEl = q(".status");
    const canvasWrap = q(".canvas-wrap"), canvas = q(".draw-canvas"), ctx = canvas.getContext?.("2d");
    const textPop = q(".text-pop"), textPopInput = q(".text-pop-input");
    let baseImg = null, hoverState = null;
    // The host asks before it loads the page again: that would drop what is not sent yet.
    let sent = "";
    const work = () => JSON.stringify([state.annotations, globalNote.value, state.canvasOpen]);
    window.__herdrAnnotatorUnsent = () => Boolean(state.annotations.length || globalNote.value || state.canvasOpen) && work() !== sent;

    const setStatus = (msg) => { statusEl.textContent = msg || ""; };
    const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const isInspectActive = () => !state.hidden && state.open && state.mode === "inspect" && !state.canvasOpen;

    function showHoverBox(r, tagName, id, cls) {
      hoverBox.style.display = "block";
      hoverBox.style.left = r.left + "px"; hoverBox.style.top = r.top + "px";
      hoverBox.style.width = r.width + "px"; hoverBox.style.height = r.height + "px";
      const shortCls = typeof cls === "string" && cls.trim() ? "." + cls.trim().split(/\\s+/).slice(0, 2).join(".") : "";
      hoverTag.textContent = \`\${tagName}\${id ? "#" + id : shortCls} (\${Math.round(r.width)}×\${Math.round(r.height)}) · ↑↓切层级\`;
    }

    function syncChildFrames() {
      const inspectActive = isInspectActive();
      document.querySelectorAll("iframe").forEach((f) => {
        try { f.contentWindow?.postMessage({ __herdrInspectState: inspectActive }, "*"); } catch {}
      });
    }

    function bindSameOriginIframe(frameEl, inspectSig, boundDocs, parentOffsetFn = () => ({ left: 0, top: 0 }), parentPrefix = "") {
      if (!frameEl || frameEl.tagName !== "IFRAME") return;
      let subDoc = null, subWin = null;
      try { subDoc = frameEl.contentDocument; subWin = frameEl.contentWindow; } catch { return; }
      if (!subDoc || !subWin || boundDocs.has(subDoc)) return;
      boundDocs.add(subDoc);
      try { subWin.__herdrAnnotatorCleanup?.(); subWin.__herdrSameOriginBound = VERSION; } catch {}
      try { subDoc.querySelectorAll("#" + HOST_ID).forEach((el) => el.remove()); } catch {}

      const getOffset = () => {
        const p = parentOffsetFn(), r = frameEl.getBoundingClientRect();
        return { left: p.left + r.left, top: p.top + r.top };
      };
      const framePrefix = parentPrefix ? parentPrefix + " >> " + cssSelector(frameEl) : cssSelector(frameEl);
      const optCap = { capture: true, signal: inspectSig };

      subDoc.addEventListener("mousemove", (ev) => {
        const hit = deepElementFromPoint(subDoc, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) { if (!hit) hoverBox.style.display = "none"; return; }
        const off = getOffset();
        hoverState = { el: hit.el, offX: off.left + (hit.offX || 0), offY: off.top + (hit.offY || 0), prefix: hit.prefix ? framePrefix + " >> " + hit.prefix : framePrefix, stack: [] };
        showHoverBox({ left: hit.rect.left + off.left, top: hit.rect.top + off.top, width: hit.rect.width, height: hit.rect.height }, hit.el.tagName.toLowerCase(), hit.el.id || "", typeof hit.el.className === "string" ? hit.el.className : "");
      }, optCap);
      subDoc.addEventListener("mouseleave", () => { hoverBox.style.display = "none"; }, { signal: inspectSig });
      const blockDown = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
      subDoc.addEventListener("mousedown", blockDown, optCap);
      subDoc.addEventListener("pointerdown", blockDown, optCap);
      subDoc.addEventListener("wheel", (ev) => {
        if (!ev.altKey) return;
        if (stepHoverHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
      }, { capture: true, passive: false, signal: inspectSig });
      subDoc.addEventListener("click", (ev) => {
        const hit = deepElementFromPoint(subDoc, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) return;
        ev.preventDefault(); ev.stopPropagation();
        const off = getOffset(), chosen = hoverState?.el || hit.el, rawR = chosen.getBoundingClientRect();
        const offX = hoverState ? hoverState.offX : (off.left + (hit.offX || 0));
        const offY = hoverState ? hoverState.offY : (off.top + (hit.offY || 0));
        const pref = hoverState ? hoverState.prefix : (hit.prefix ? framePrefix + " >> " + hit.prefix : framePrefix);
        pushElementAnnotation(buildElementPayload(chosen, { left: rawR.left + offX, top: rawR.top + offY, width: rawR.width, height: rawR.height }, pref));
      }, optCap);
      // The picker sends its keys here itself, but it only runs in frames that were loaded after it.
      if (!subWin.__herdrChildPickerVersion) subDoc.addEventListener("keydown", onKey, optCap);
      subDoc.querySelectorAll("iframe").forEach((cf) => bindSameOriginIframe(cf, inspectSig, boundDocs, getOffset, framePrefix));
    }

    function syncInspectListeners() {
      const want = isInspectActive();
      if (!want) {
        detachInspect();
        hoverBox.style.display = "none";
        hoverState = null;
        return;
      }
      if (inspectAc) return;
      inspectAc = typeof AbortController === "function" ? new AbortController() : null;
      const isig = inspectAc?.signal;
      const cap = isig ? { capture: true, signal: isig } : true;
      const blockTopDown = (ev) => {
        if (ev.composedPath?.().includes(host)) return;
        const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) return;
        ev.preventDefault(); ev.stopPropagation();
      };
      document.addEventListener("mousedown", blockTopDown, cap);
      document.addEventListener("pointerdown", blockTopDown, cap);
      document.addEventListener("mousemove", (ev) => {
        if (ev.composedPath?.().includes(host)) { hoverBox.style.display = "none"; return; }
        const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) { if (!hit) hoverBox.style.display = "none"; return; }
        hoverState = { el: hit.el, offX: hit.offX || 0, offY: hit.offY || 0, prefix: hit.prefix || "", stack: [] };
        showHoverBox(hit.rect, hit.el.tagName.toLowerCase(), hit.el.id || "", typeof hit.el.className === "string" ? hit.el.className : "");
      }, cap);
      document.addEventListener("wheel", (ev) => {
        if (!ev.altKey) return;
        if (stepHoverHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
      }, isig ? { capture: true, passive: false, signal: isig } : { capture: true, passive: false });
      document.addEventListener("click", (ev) => {
        if (ev.composedPath?.().includes(host)) return;
        const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) return;
        ev.preventDefault(); ev.stopPropagation();
        const chosen = hoverState?.el || hit.el, rawR = chosen.getBoundingClientRect();
        const offX = hoverState ? hoverState.offX : (hit.offX || 0);
        const offY = hoverState ? hoverState.offY : (hit.offY || 0);
        const pref = hoverState ? hoverState.prefix : (hit.prefix || "");
        pushElementAnnotation(buildElementPayload(chosen, { left: rawR.left + offX, top: rawR.top + offY, width: rawR.width, height: rawR.height }, pref));
      }, cap);

      const boundDocs = new WeakSet();
      const scanNow = () => {
        document.querySelectorAll("iframe").forEach((f) => bindSameOriginIframe(f, isig, boundDocs));
        syncChildFrames();
      };
      scanNow();
      try {
        if (typeof MutationObserver === "function") {
          iframeObserver = new MutationObserver((muts) => {
            let hasIframe = false;
            for (let i = 0; i < muts.length && !hasIframe; i++) {
              for (const n of muts[i].addedNodes || []) {
                if (n?.nodeType === 1 && (n.tagName === "IFRAME" || n.querySelector?.("iframe"))) { hasIframe = true; break; }
              }
            }
            if (!hasIframe || iframeTimer) return;
            iframeTimer = setTimeout(() => { iframeTimer = null; if (isInspectActive()) scanNow(); }, 100);
          });
          iframeObserver.observe(document.documentElement, { childList: true, subtree: true });
        }
      } catch {}
    }
    window.__herdrAnnotatorScanIframes = () => { if (isInspectActive()) syncChildFrames(); };

    function applyVisibility() {
      const showPanel = !state.hidden && state.open;
      panelEl.style.display = showPanel ? "flex" : "none";
      pinsEl.style.display = showPanel && !state.canvasOpen ? "block" : "none";
      canvasWrap.style.display = state.canvasOpen ? "flex" : "none";
      syncInspectListeners();
      syncChildFrames();
    }

    function applyView() {
      root.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-view") === state.view));
      listEl.style.display = state.view === "annotate" ? "flex" : "none";
      footEl.style.display = state.view === "annotate" ? "flex" : "none";
      histEl.style.display = state.view === "history" ? "flex" : "none";
    }

    async function refreshAgents() {
      try {
        const agents = await callHost("list_agents", {});
        state.agents = Array.isArray(agents) ? agents : [];
        agentSel.innerHTML = state.agents.length
          ? state.agents.map((a) => \`<option value="\${escHtml(a.terminal)}">\${escHtml(a.label)}</option>\`).join("")
          : '<option value="">未找到活跃 Agent 终端</option>';
        if (state.agents[0] && !state.selectedAgent) state.selectedAgent = state.agents[0].terminal;
        if (state.selectedAgent) agentSel.value = state.selectedAgent;
      } catch (e) { setStatus("读取 Agent 列表失败: " + e.message); }
    }

    async function refreshHistory() {
      try {
        const items = await callHost("list_history", { limit: 15 });
        state.history = Array.isArray(items) ? items : [];
        histEl.innerHTML = "";
        if (!state.history.length) { histEl.innerHTML = '<div class="empty">暂无历史标注提交记录</div>'; return; }
        state.history.forEach((h) => {
          const card = document.createElement("div");
          card.className = "card";
          card.innerHTML = \`<div class="row sb"><strong class="title-el">\${escHtml(h.title || h.url || "标注记录")}</strong><button class="btn sm primary">重发</button></div><div class="meta-el">\${escHtml(String(h.globalNote || h.url || "").slice(0, 120))}</div>\`;
          card.querySelector("button").addEventListener("click", async () => {
            setStatus("正在重发给 Agent…");
            try {
              const res = await callHost("resend_history", { id: h.id, terminal: state.selectedAgent || agentSel.value });
              setStatus("✓ 已重发给 Agent (" + (res?.terminal || "ok") + ")");
            } catch (e) { setStatus("重发失败: " + e.message); }
          });
          histEl.appendChild(card);
        });
      } catch (e) { setStatus("读取历史失败: " + e.message); }
    }
    agentSel.addEventListener("change", () => { state.selectedAgent = agentSel.value; });

    function drop(at, count) {
      const items = state.annotations.splice(at, count);
      if (items.length) state.dropped.push({ at, items, shot: state.screenshotDataUrl });
      renderPinsAndList();
    }

    function renderPinsAndList() {
      cntEl.textContent = String(state.annotations.length);
      q(".undo-drop").hidden = !state.dropped.length;
      pinsEl.innerHTML = ""; listEl.innerHTML = "";
      if (!state.annotations.length) {
        listEl.innerHTML = '<div class="empty">点击页面任意元素添加标注，或点击下方「截图标注」涂鸦。</div>';
        return;
      }
      state.annotations.forEach((a, i) => {
        a.index = i + 1;
        if (a.rect && a.kind === "element") {
          const pin = document.createElement("div");
          pin.className = "pin"; pin.textContent = String(a.index);
          pin.style.left = Math.max(12, Math.min(window.innerWidth - 12, a.rect.x + 8)) + "px";
          pin.style.top = Math.max(12, Math.min(window.innerHeight - 12, a.rect.y + 8)) + "px";
          pinsEl.appendChild(pin);
        }
        const card = document.createElement("div");
        card.className = "card";
        card.innerHTML = \`<div class="row sb"><strong class="title-el">#\${a.index} \${a.kind === "drawing" ? "截图标注" : "&lt;" + escHtml(a.tag || "el") + "&gt;"}</strong><button class="btn sm danger">删除</button></div>\${a.selector ? \`<div class="sel-el">\${escHtml(a.selector)}</div>\` : ""}<textarea placeholder="输入修改说明（例如：间距偏大，改成 12px）…"></textarea>\`;
        const ta = card.querySelector("textarea");
        ta.value = a.comment || "";
        ta.addEventListener("input", () => { a.comment = ta.value; });
        card.querySelector("button").addEventListener("click", () => drop(i, 1));
        listEl.appendChild(card);
      });
    }

    function redrawCanvas() {
      if (!baseImg || !ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(baseImg, 0, 0, canvas.width, canvas.height);
      for (const d of state.drawings) {
        ctx.strokeStyle = d.color; ctx.fillStyle = d.color; ctx.lineWidth = 3;
        if (d.tool === "rect") ctx.strokeRect(d.x1, d.y1, d.x2 - d.x1, d.y2 - d.y1);
        else if (d.tool === "arrow") {
          ctx.beginPath(); ctx.moveTo(d.x1, d.y1); ctx.lineTo(d.x2, d.y2); ctx.stroke();
          const ang = Math.atan2(d.y2 - d.y1, d.x2 - d.x1);
          ctx.beginPath(); ctx.moveTo(d.x2, d.y2);
          ctx.lineTo(d.x2 - 14 * Math.cos(ang - 0.5), d.y2 - 14 * Math.sin(ang - 0.5));
          ctx.lineTo(d.x2 - 14 * Math.cos(ang + 0.5), d.y2 - 14 * Math.sin(ang + 0.5));
          ctx.closePath(); ctx.fill();
        } else if (d.tool === "pen" && d.pts?.length > 1) {
          ctx.beginPath(); ctx.moveTo(d.pts[0][0], d.pts[0][1]);
          for (let k = 1; k < d.pts.length; k++) ctx.lineTo(d.pts[k][0], d.pts[k][1]);
          ctx.stroke();
        } else if (d.tool === "text" && d.text) {
          ctx.font = "bold 20px -apple-system, sans-serif";
          ctx.fillText(d.text, d.x1, d.y1);
        }
      }
    }

    const closeTextPop = () => { state.pendingTextPt = null; textPop.style.display = "none"; textPopInput.value = ""; };
    const commitTextPop = () => {
      const txt = textPopInput.value.trim();
      if (txt && state.pendingTextPt) {
        state.drawings.push({ tool: "text", color: state.color, x1: state.pendingTextPt[0], y1: state.pendingTextPt[1], text: txt });
        redrawCanvas();
      }
      closeTextPop();
    };

    async function openCaptureCanvas() {
      host.style.display = "none";
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      try {
        const res = await callHost("capture_viewport", {});
        host.style.display = "";
        if (!res?.dataUrl) return setStatus("截图失败");
        // Not an <img>: a page's CSP blocks data: pictures.
        const bytes = Uint8Array.from(atob(res.dataUrl.split(",")[1]), (c) => c.charCodeAt(0));
        baseImg = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        canvas.width = baseImg.width; canvas.height = baseImg.height;
        state.drawings = []; redrawCanvas(); state.canvasOpen = true; closeTextPop(); applyVisibility();
      } catch (e) { host.style.display = ""; setStatus("截图失败: " + e.message); }
    }

    const canvasPt = (ev) => {
      const r = canvas.getBoundingClientRect();
      return [(ev.clientX - r.left) * (canvas.width / r.width), (ev.clientY - r.top) * (canvas.height / r.height), ev.clientX - r.left, ev.clientY - r.top];
    };
    canvas.addEventListener("mousedown", (ev) => {
      const [x, y, lx, ly] = canvasPt(ev);
      if (state.tool === "text") {
        state.pendingTextPt = [x, y];
        textPop.style.left = Math.max(8, lx) + "px"; textPop.style.top = Math.max(8, ly) + "px";
        textPop.style.display = "flex"; textPopInput.value = "";
        setTimeout(() => textPopInput.focus(), 10);
        return;
      }
      closeTextPop();
      state.drawingNow = state.tool === "pen" ? { tool: "pen", color: state.color, pts: [[x, y]] } : { tool: state.tool, color: state.color, x1: x, y1: y, x2: x, y2: y };
      state.drawings.push(state.drawingNow);
    });
    canvas.addEventListener("mousemove", (ev) => {
      if (!state.drawingNow) return;
      const [x, y] = canvasPt(ev);
      if (state.drawingNow.tool === "pen") state.drawingNow.pts.push([x, y]);
      else { state.drawingNow.x2 = x; state.drawingNow.y2 = y; }
      redrawCanvas();
    });
    window.addEventListener("mouseup", () => { state.drawingNow = null; }, sig ? { signal: sig } : undefined);
    textPopInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); commitTextPop(); }
      else if (ev.key === "Escape") { ev.preventDefault(); closeTextPop(); }
    });

    function pushElementAnnotation(item) {
      state.annotations.push(item);
      renderPinsAndList();
      setTimeout(() => listEl.querySelectorAll("textarea")[state.annotations.length - 1]?.focus(), 20);
    }

    function stepHoverHierarchy(dir) {
      if (!hoverState?.el) return false;
      if (dir < 0) {
        const p = hoverState.el.parentElement;
        if (!p || p === document.documentElement) return false;
        hoverState.stack.push(hoverState.el); hoverState.el = p;
      } else {
        const next = hoverState.stack.pop() || hoverState.el.firstElementChild;
        if (!next) return false;
        hoverState.el = next;
      }
      const r = hoverState.el.getBoundingClientRect();
      showHoverBox({ left: r.left + hoverState.offX, top: r.top + hoverState.offY, width: r.width, height: r.height },
        hoverState.el.tagName.toLowerCase(), hoverState.el.id || "", typeof hoverState.el.className === "string" ? hoverState.el.className : "");
      return true;
    }

    window.addEventListener("message", (ev) => {
      const d = ev.data;
      if (!d || typeof d !== "object" || !d.__herdrChildPick) return;
      const frameEl = [...document.querySelectorAll("iframe")].find((f) => f.contentWindow === ev.source);
      if (d.__herdrChildPick === "hello") { syncChildFrames(); return; }
      if (d.__herdrChildPick === "shortcut") {
        // The page can post this too, so it only ever closes the panel.
        if (d.key === "AltA") { if (state.open) window.__herdrAnnotatorSetVisibility("collapse"); }
        else if (d.key === "Escape") {
          if (state.pendingTextPt) closeTextPop();
          else if (state.canvasOpen) { state.canvasOpen = false; applyVisibility(); }
          else if (state.open) window.__herdrAnnotatorSetVisibility("collapse");
        }
        return;
      }
      if (!isInspectActive()) { hoverBox.style.display = "none"; return; }
      const fRect = frameEl ? frameEl.getBoundingClientRect() : { left: 0, top: 0 };
      if (d.__herdrChildPick === "leave") { hoverBox.style.display = "none"; return; }
      if (d.__herdrChildPick === "hover" && d.rect) {
        hoverState = null;
        showHoverBox({ left: fRect.left + d.rect.left, top: fRect.top + d.rect.top, width: d.rect.width, height: d.rect.height }, d.tag || "div", d.id || "", d.classes || "");
        return;
      }
      if (d.__herdrChildPick === "pick" && d.item) {
        const prefix = frameEl ? cssSelector(frameEl) : "iframe";
        pushElementAnnotation({
          ...d.item, comment: "",
          selector: prefix + " >> " + (d.item.selector || d.item.tag || "div"),
          rect: d.item.rect ? { x: Math.round(fRect.left + d.item.rect.x), y: Math.round(fRect.top + d.item.rect.y), w: Math.round(d.item.rect.w), h: Math.round(d.item.rect.h) } : null,
        });
      }
    }, sig ? { signal: sig } : undefined);

    root.addEventListener("click", async (ev) => {
      const btn = ev.target?.closest?.("button");
      if (!btn) return;
      const mode = btn.getAttribute("data-mode");
      if (mode) {
        state.mode = mode;
        root.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-mode") === mode));
        syncInspectListeners(); syncChildFrames();
        return;
      }
      const tool = btn.getAttribute("data-tool");
      if (tool) {
        state.tool = tool;
        root.querySelectorAll("[data-tool]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-tool") === tool));
        return;
      }
      const view = btn.getAttribute("data-view");
      if (view) {
        state.view = view; applyView();
        if (view === "history") refreshHistory();
        return;
      }
      const act = btn.getAttribute("data-act");
      if (act === "expand") window.__herdrAnnotatorSetVisibility("expand");
      else if (act === "close") window.__herdrAnnotatorSetVisibility("collapse");
      else if (act === "hide") window.__herdrAnnotatorSetVisibility("hide");
      else if (act === "clear") { drop(0, state.annotations.length); state.screenshotDataUrl = ""; }
      else if (act === "undo-drop") {
        const { at, items, shot } = state.dropped.pop();
        state.annotations.splice(at, 0, ...items);
        state.screenshotDataUrl ||= shot;
        renderPinsAndList();
      }
      else if (act === "capture") openCaptureCanvas();
      else if (act === "undo-draw") { state.drawings.pop(); redrawCanvas(); }
      else if (act === "cancel-draw") { closeTextPop(); state.canvasOpen = false; applyVisibility(); }
      else if (act === "commit-text") commitTextPop();
      else if (act === "cancel-text") closeTextPop();
      else if (act === "save-draw") {
        closeTextPop();
        state.screenshotDataUrl = canvas.toDataURL("image/png");
        state.annotations.push({ kind: "drawing", shape: state.drawings.map((d) => d.tool).join("+") || "screenshot", comment: "" });
        state.canvasOpen = false; applyVisibility(); renderPinsAndList();
      } else if (act === "submit") {
        if (state.submitting) return;
        state.submitting = true; setStatus("正在保存截图并提交给 Agent…");
        try {
          if (!state.screenshotDataUrl) {
            host.style.display = "none";
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const cap = await callHost("capture_viewport", {}).catch(() => null);
            host.style.display = "";
            if (cap?.dataUrl) state.screenshotDataUrl = cap.dataUrl;
          }
          const sending = work();
          const res = await callHost("submit_to_agent", {
            terminal: state.selectedAgent || agentSel.value, url: location.href, title: document.title,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            annotations: state.annotations, globalNote: globalNote.value, screenshotBase64: state.screenshotDataUrl,
          });
          sent = sending;
          setStatus("✓ 已发送给 Agent (" + (res?.terminal || "ok") + ")");
        } catch (e) { setStatus("发送失败: " + e.message); }
        finally { state.submitting = false; }
      }
    });
    q(".color-pick")?.addEventListener("input", (ev) => { state.color = ev.target.value; });

    function onKey(ev) {
      if (!ev.isTrusted) return;
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
        ev.preventDefault();
        window.__herdrAnnotatorSetVisibility(state.hidden || !state.open ? "expand" : "collapse");
      } else if (isInspectActive() && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
        if (stepHoverHierarchy(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
      } else if (ev.key === "Escape") {
        if (state.pendingTextPt) closeTextPop();
        else if (state.canvasOpen) { state.canvasOpen = false; applyVisibility(); }
        else if (state.open) window.__herdrAnnotatorSetVisibility("collapse");
      }
    }
    document.addEventListener("keydown", onKey, sig ? { capture: true, signal: sig } : true);

    window.__herdrAnnotatorSetVisibility = (mode) => {
      if (mode === "hide") { state.hidden = true; state.open = false; state.canvasOpen = false; }
      else if (mode === "expand") { state.hidden = false; state.open = true; }
      else if (mode === "collapse") { state.hidden = false; state.open = false; state.canvasOpen = false; }
      else {
        if (state.hidden) { state.hidden = false; state.open = true; }
        else { state.open = !state.open; if (!state.open) state.canvasOpen = false; }
      }
      applyVisibility();
      if (!state.hidden && state.open) {
        refreshAgents();
        if (state.view === "history") refreshHistory();
      }
      return { open: state.open, hidden: state.hidden };
    };
    window.__herdrAnnotatorToggle = (show) => window.__herdrAnnotatorSetVisibility(typeof show === "boolean" ? (show ? "expand" : "collapse") : "toggle");
    applyVisibility();
    applyView();
    return true;
  }

  if (!mount()) {
    const preAc = typeof AbortController === "function" ? new AbortController() : null;
    const prevCleanup = window.__herdrAnnotatorCleanup;
    window.__herdrAnnotatorCleanup = () => { try { preAc?.abort(); } catch {} try { prevCleanup?.(); } catch {} };
    document.addEventListener("DOMContentLoaded", () => { mount(); }, preAc ? { once: true, signal: preAc.signal } : { once: true });
  }
  return "injected-v7";
})();`;

export const CHILD_FRAME_PICKER_SCRIPT = `(() => {
  const VERSION = ${OVERLAY_VERSION};
  if (window === window.top) return "top-frame-skip";
  try { window.__herdrAnnotatorCleanup?.(); } catch {}
  try { document.querySelectorAll("#__herdr_annotator_host").forEach((el) => el.remove()); } catch {}
  if ((window.__herdrChildPickerVersion || 0) > VERSION) return "newer-child-mounted";
  if (window.__herdrSameOriginBound === VERSION) return "same-origin-handled";
  if (window.__herdrChildPickerVersion === VERSION) {
    try { window.top.postMessage({ __herdrChildPick: "hello" }, "*"); } catch {}
    return "child-already-loaded";
  }
  try { window.__herdrChildPickerCleanup?.(); } catch {}
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  const sig = ac?.signal;
  let inspectAc = null;
  let active = false, currentEl = null, childStack = [];
  const detachChildInspect = () => { try { inspectAc?.abort(); } catch {} inspectAc = null; currentEl = null; childStack = []; };
  window.__herdrChildPickerCleanup = () => { detachChildInspect(); try { ac?.abort(); } catch {} };
  window.__herdrChildPickerVersion = VERSION;

  ${SHARED_CSS_SEL}

  function deepHit(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      let inner = null;
      try { inner = el.shadowRoot.elementFromPoint(x, y); } catch {}
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function emitHover(el) {
    if (!el || el.nodeType !== 1) return;
    const r = el.getBoundingClientRect();
    try {
      window.top.postMessage({
        __herdrChildPick: "hover",
        rect: { left: r.left, top: r.top, width: r.width, height: r.height },
        tag: el.tagName.toLowerCase(), id: el.id || "",
        classes: typeof el.className === "string" ? el.className : "",
        selector: cssSelector(el),
      }, "*");
    } catch {}
  }

  function stepHierarchy(dir) {
    if (!currentEl) return false;
    if (dir < 0) {
      const p = currentEl.parentElement;
      if (!p || p === document.documentElement) return false;
      childStack.push(currentEl); currentEl = p;
    } else {
      const next = childStack.pop() || currentEl.firstElementChild;
      if (!next) return false;
      currentEl = next;
    }
    emitHover(currentEl);
    return true;
  }

  function syncChildInspect(nextActive) {
    active = Boolean(nextActive);
    if (!active) { detachChildInspect(); return; }
    if (inspectAc) return;
    inspectAc = typeof AbortController === "function" ? new AbortController() : null;
    const isig = inspectAc?.signal;
    const cap = isig ? { capture: true, signal: isig } : true;
    document.addEventListener("mousemove", (ev) => {
      const el = deepHit(ev.clientX, ev.clientY);
      if (!el) return;
      currentEl = el; childStack = []; emitHover(el);
    }, cap);
    document.addEventListener("mouseleave", () => {
      try { window.top.postMessage({ __herdrChildPick: "leave" }, "*"); } catch {}
    }, isig ? { signal: isig } : undefined);
    const blockDown = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    document.addEventListener("mousedown", blockDown, cap);
    document.addEventListener("pointerdown", blockDown, cap);
    document.addEventListener("wheel", (ev) => {
      if (!ev.altKey) return;
      if (stepHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
    }, isig ? { capture: true, passive: false, signal: isig } : { capture: true, passive: false });
    document.addEventListener("click", (ev) => {
      const el = currentEl || deepHit(ev.clientX, ev.clientY);
      if (!el) return;
      ev.preventDefault(); ev.stopPropagation();
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      try {
        window.top.postMessage({
          __herdrChildPick: "pick",
          item: {
            kind: "element", selector: cssSelector(el), tag: el.tagName.toLowerCase(), id: el.id || "",
            classes: typeof el.className === "string" ? el.className : "",
            text: (el.innerText || el.textContent || "").trim().slice(0, 160),
            component: el.getAttribute?.("data-component") || el.getAttribute?.("data-testid") || "",
            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding, margin: cs.margin },
            outerHtml: (el.outerHTML || "").slice(0, 500), comment: "",
          },
        }, "*");
      } catch {}
    }, cap);
  }

  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (d && typeof d === "object" && typeof d.__herdrInspectState === "boolean") syncChildInspect(d.__herdrInspectState);
  }, sig ? { signal: sig } : undefined);

  document.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
      ev.preventDefault();
      try { window.top.postMessage({ __herdrChildPick: "shortcut", key: "AltA" }, "*"); } catch {}
    } else if (ev.key === "Escape") {
      try { window.top.postMessage({ __herdrChildPick: "shortcut", key: "Escape" }, "*"); } catch {}
    } else if (active && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
      if (stepHierarchy(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
    }
  }, sig ? { capture: true, signal: sig } : true);

  try { window.top.postMessage({ __herdrChildPick: "hello" }, "*"); } catch {}
  return "child-injected-v7";
})();`;
