// Self-contained Shadow-DOM Annotator Overlay v2 injected via CDP Runtime.addBinding.
// CSP/sandbox-proof: uses adoptedStyleSheets (works even when <style> tags are blocked) + explicit inline display/pointer-events.

export const OVERLAY_VERSION = 4;

export const OVERLAY_SCRIPT = `(() => {
  const VERSION = ${OVERLAY_VERSION};
  const HOST_ID = "__herdr_annotator_host";
  if (window.__herdrAnnotatorMountedVersion === VERSION && document.querySelectorAll("#" + HOST_ID).length === 1) {
    return "already-loaded";
  }

  const CSS_TEXT = \`
    :host { all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif !important; font-size: 13px !important; line-height: 1.4 !important; color: #0f172a !important; text-align: left !important; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; }
    .hover-box { position:fixed; pointer-events:none; border:2px solid #2563eb; background:rgba(37,99,235,0.10); border-radius:4px; transition:all 35ms ease-out; }
    .hover-tag { position:absolute; top:-22px; left:0; background:#0f172a; color:#fff; font-size:11px; padding:2px 6px; border-radius:4px; white-space:nowrap; max-width:340px; overflow:hidden; text-overflow:ellipsis; }
    .pin { position:fixed; pointer-events:auto; width:22px; height:22px; margin:-11px 0 0 -11px; border-radius:11px; background:#ef4444; color:#fff; font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 8px rgba(0,0,0,0.28); cursor:pointer; border:2px solid #fff; }
    .fab-wrap { position:fixed; bottom:16px; right:96px; pointer-events:auto; display:inline-flex; align-items:center; border-radius:999px; background:#0f172a; color:#fff; border:1px solid #334155; box-shadow:0 6px 20px rgba(15,23,42,0.26); opacity:0.92; transition:opacity 120ms; overflow:hidden; }
    .fab-wrap:hover { opacity:1; }
    .fab-main { border:none; background:transparent; color:#fff; padding:7px 11px 7px 13px; cursor:pointer; font-size:12px; font-weight:600; display:inline-flex; align-items:center; gap:5px; }
    .fab-close { border:none; border-left:1px solid #334155; background:transparent; color:#94a3b8; padding:7px 10px 7px 8px; cursor:pointer; font-size:13px; line-height:1; }
    .fab-close:hover { color:#fff; background:rgba(255,255,255,0.10); }
    .panel { position:fixed; top:14px; right:14px; width:344px; max-height:calc(100vh - 96px); pointer-events:auto; flex-direction:column; background:#ffffff; color:#0f172a; border:1px solid #cbd5e1; border-radius:12px; box-shadow:0 12px 32px rgba(15,23,42,0.18); overflow:hidden; }
    .phead { padding:9px 11px; border-bottom:1px solid #e2e8f0; display:flex; align-items:center; justify-content:space-between; font-weight:600; font-size:12.5px; background:#f8fafc; gap:6px; }
    .row { display:flex; align-items:center; gap:5px; }
    .plist, .hlist { overflow:auto; padding:8px; flex-direction:column; gap:8px; max-height:360px; }
    .card { border:1px solid #e2e8f0; border-radius:8px; padding:8px; background:#f8fafc; display:flex; flex-direction:column; gap:5px; }
    .card textarea { width:100%; min-height:46px; border:1px solid #cbd5e1; border-radius:6px; padding:6px; font-size:12px; resize:vertical; background:#fff; color:#0f172a; }
    .pfoot { padding:9px 10px; border-top:1px solid #e2e8f0; flex-direction:column; gap:6px; background:#f8fafc; }
    .pfoot select, .pfoot textarea { width:100%; border:1px solid #cbd5e1; border-radius:6px; padding:6px 8px; font-size:12px; background:#fff; color:#0f172a; }
    .bar { position:fixed; bottom:16px; left:50%; transform:translateX(-50%); pointer-events:auto; align-items:center; gap:6px; padding:6px 10px; background:#ffffff; color:#0f172a; border:1px solid #cbd5e1; border-radius:12px; box-shadow:0 10px 30px rgba(15,23,42,0.18); font-size:12px; }
    .btn { border:1px solid #e2e8f0; background:#f8fafc; color:#0f172a; padding:5px 9px; border-radius:7px; cursor:pointer; font-size:12px; font-weight:500; white-space:nowrap; }
    .btn:hover { background:#e2e8f0; }
    .btn.sm { padding:3px 7px; font-size:11px; }
    .btn.on { background:#2563eb; color:#fff; border-color:#2563eb; }
    .btn.primary { background:#0f172a; color:#fff; border-color:#0f172a; }
    .btn.danger { color:#dc2626; }
    .vtab { border:none; background:transparent; color:#64748b; padding:3px 8px; border-radius:6px; cursor:pointer; font-size:12px; font-weight:600; }
    .vtab.on { background:#e2e8f0; color:#0f172a; }
    .status { font-size:11px; color:#2563eb; min-height:14px; }
    .empty { font-size:12px; color:#64748b; padding:10px 4px; text-align:center; }
    .canvas-wrap { position:fixed; inset:0; pointer-events:auto; background:rgba(15,23,42,0.72); align-items:center; justify-content:center; flex-direction:column; gap:10px; }
    .canvas-bar { display:flex; gap:6px; background:#fff; padding:6px 10px; border-radius:10px; align-items:center; box-shadow:0 6px 20px rgba(0,0,0,0.22); }
    .canvas-stage { position:relative; display:inline-flex; }
    canvas { max-width:92vw; max-height:80vh; border:2px solid #fff; border-radius:8px; background:#fff; cursor:crosshair; }
    .text-pop { position:absolute; background:#fff; border:1px solid #2563eb; border-radius:6px; padding:4px 6px; box-shadow:0 4px 14px rgba(0,0,0,0.2); display:flex; gap:4px; align-items:center; }
    .text-pop input { border:none; outline:none; font-size:13px; width:170px; color:#0f172a; }
  \`;

  const state = {
    open: false,
    hidden: false,
    canvasOpen: false,
    view: "annotate",
    mode: "inspect",
    tool: "rect",
    color: "#ef4444",
    annotations: [],
    history: [],
    agents: [],
    selectedAgent: "",
    screenshotDataUrl: "",
    drawings: [],
    drawingNow: null,
    submitting: false,
    pendingTextPt: null,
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
  function callHost(action, payload = {}) {
    return new Promise((res, rej) => {
      if (typeof window.__herdrAnnotatorBridge !== "function") return rej(new Error("Herdr CDP bridge unavailable"));
      const reqId = "r" + (++reqSeq);
      pending.set(reqId, { res, rej });
      window.__herdrAnnotatorBridge(JSON.stringify({ reqId, action, payload }));
      setTimeout(() => { if (pending.has(reqId)) { pending.delete(reqId); rej(new Error("Bridge timeout")); } }, 20000);
    });
  }

  function cssSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + (window.CSS?.escape ? CSS.escape(el.id) : el.id);
    const esc = (s) => (window.CSS?.escape ? CSS.escape(s) : s);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift("#" + esc(cur.id)); break; }
      const cls = [...(cur.classList || [])].filter((c) => c && !/^(hover|focus|active)$/.test(c)).slice(0, 2);
      if (cls.length) seg += "." + cls.map(esc).join(".");
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.tagName === cur.tagName);
        if (same.length > 1) seg += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(" > ");
  }

  function detectComponent(el) {
    if (!el) return "";
    for (const k of Object.keys(el)) {
      if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
        let f = el[k];
        for (let i = 0; i < 8 && f; i++, f = f.return) {
          const n = f.type?.displayName || f.type?.name;
          if (n && /^[A-Z]/.test(n)) return n;
        }
      }
      if (k === "__vueParentComponent") return el[k]?.type?.name || el[k]?.type?.__name || "";
    }
    return el.getAttribute?.("data-component") || el.getAttribute?.("data-testid") || "";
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
        if (!subDoc) {
          const r = el.getBoundingClientRect();
          return { el, rect: { left: r.left + offX, top: r.top + offY, width: r.width, height: r.height }, prefix: prefix.join(" >> "), opaqueIframe: true };
        }
        const fr = el.getBoundingClientRect();
        prefix.push(cssSelector(el));
        offX += fr.left;
        offY += fr.top;
        cx -= fr.left;
        cy -= fr.top;
        doc = subDoc;
        continue;
      }
      const r = el.getBoundingClientRect();
      return { el, rect: { left: r.left + offX, top: r.top + offY, width: r.width, height: r.height }, prefix: prefix.join(" >> "), offX, offY, opaqueIframe: false };
    }
    return null;
  }

  function buildElementPayload(el, rect, prefix = "") {
    const win = el.ownerDocument?.defaultView || window;
    const cs = win.getComputedStyle(el);
    const sel = cssSelector(el);
    return {
      kind: "element",
      selector: prefix ? prefix + " >> " + sel : sel,
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      classes: typeof el.className === "string" ? el.className : "",
      text: (el.innerText || el.textContent || "").trim().slice(0, 160),
      component: detectComponent(el),
      rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) },
      styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding, margin: cs.margin },
      outerHtml: (el.outerHTML || "").slice(0, 500),
      comment: "",
    };
  }

  function mount() {
    if (!document.documentElement) return false;
    if (window.__herdrAnnotatorMountedVersion === VERSION && document.querySelectorAll("#" + HOST_ID).length === 1) {
      return true;
    }
    try { window.__herdrAnnotatorSetVisibility?.("hide"); } catch {}
    try { window.__herdrAnnotatorCleanup?.(); } catch {}
    document.querySelectorAll("#" + HOST_ID).forEach((el) => el.remove());

    const ac = typeof AbortController === "function" ? new AbortController() : null;
    const sig = ac?.signal;
    let iframeObserver = null;
    window.__herdrAnnotatorCleanup = () => { try { iframeObserver?.disconnect(); } catch {} try { ac?.abort(); } catch {} };
    window.__herdrAnnotatorVersion = VERSION;
    window.__herdrAnnotatorMountedVersion = VERSION;
    window.__herdrAnnotatorLoaded = true;

    const host = document.createElement("div");
    host.id = HOST_ID;
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const root = host.attachShadow({ mode: "open" });

    // Primary CSP/sandbox-proof stylesheet via Constructable Stylesheets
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
      <div class="hover-box" style="display:none;pointer-events:none;"><div class="hover-tag"></div></div>
      <div class="pins" style="display:block;"></div>
      <div class="fab-wrap" style="display:inline-flex;position:fixed;bottom:16px;right:96px;pointer-events:auto;">
        <button class="fab-main" data-act="expand" title="展开元素与截图标注 (⌥A / Alt+A)">🎯 标注</button>
        <button class="fab-close" data-act="hide" title="隐藏标注胶囊 (按 ⌥A / Alt+A 恢复)">×</button>
      </div>
      <div class="panel" style="display:none;position:fixed;top:14px;right:14px;pointer-events:auto;">
        <div class="phead">
          <div class="row">
            <button class="vtab on" data-view="annotate">标注 (<span class="cnt">0</span>)</button>
            <button class="vtab" data-view="history">历史</button>
          </div>
          <div class="row">
            <button class="btn sm" data-act="close">收起</button>
            <button class="btn sm danger" data-act="hide" title="隐藏胶囊，按 ⌥A / Alt+A 恢复">关闭</button>
          </div>
        </div>
        <div class="plist" style="display:flex;"><div class="empty">点击页面任意元素添加标注，或点击下方「截图标注」涂鸦。</div></div>
        <div class="hlist" style="display:none;"></div>
        <div class="pfoot" style="display:flex;">
          <select class="agent-sel"><option value="">正在加载 Herdr Agent…</option></select>
          <textarea class="global-note" rows="2" placeholder="可选：补充整体修复要求…"></textarea>
          <div class="row">
            <button class="btn" data-act="clear" style="flex:0 0 auto;">清空</button>
            <button class="btn primary" data-act="submit" style="flex:1;">🤖 提交给 Agent 修复</button>
          </div>
          <div class="status"></div>
        </div>
      </div>
      <div class="canvas-wrap" style="display:none;position:fixed;inset:0;pointer-events:auto;">
        <div class="canvas-bar">
          <button class="btn on" data-tool="rect">▭ 矩形</button>
          <button class="btn" data-tool="arrow">↗ 箭头</button>
          <button class="btn" data-tool="pen">✎ 画笔</button>
          <button class="btn" data-tool="text">T 文字</button>
          <input type="color" class="color-pick" value="#ef4444" style="width:28px;height:26px;border:none;cursor:pointer;"/>
          <button class="btn" data-act="undo-draw">撤销</button>
          <button class="btn primary" data-act="save-draw">✓ 保存截图标注</button>
          <button class="btn" data-act="cancel-draw">取消</button>
        </div>
        <div class="canvas-stage">
          <canvas class="draw-canvas"></canvas>
          <div class="text-pop" style="display:none;">
            <input class="text-pop-input" placeholder="输入标注文字，回车确认…"/>
            <button class="btn sm primary" data-act="commit-text">确定</button>
            <button class="btn sm" data-act="cancel-text">取消</button>
          </div>
        </div>
      </div>
      <div class="bar" style="display:none;position:fixed;bottom:16px;left:50%;transform:translateX(-50%);pointer-events:auto;">
        <button class="btn on" data-mode="inspect">🎯 选元素</button>
        <button class="btn" data-act="capture">✏️ 截图标注</button>
        <button class="btn" data-mode="idle">👆 正常浏览</button>
        <button class="btn primary" data-act="submit">🤖 发给 Agent</button>
      </div>
    \`;
    while (wrap.firstChild) root.appendChild(wrap.firstChild);
    document.documentElement.appendChild(host);

    const q = (s) => root.querySelector(s);
    const hoverBox = q(".hover-box"), hoverTag = q(".hover-tag"), pinsEl = q(".pins");
    const fabWrap = q(".fab-wrap"), panelEl = q(".panel"), barEl = q(".bar");
    const listEl = q(".plist"), histEl = q(".hlist"), footEl = q(".pfoot");
    const cntEl = q(".cnt"), agentSel = q(".agent-sel"), globalNote = q(".global-note"), statusEl = q(".status");
    const canvasWrap = q(".canvas-wrap"), canvas = q(".draw-canvas"), ctx = canvas.getContext?.("2d");
    const textPop = q(".text-pop"), textPopInput = q(".text-pop-input");
    let baseImg = null;

    const setStatus = (msg) => { statusEl.textContent = msg || ""; };
    const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    let hoverState = null; // { el, offX, offY, prefix, stack: [] }

    function showHoverBox(r, tagName, id, cls) {
      hoverBox.style.display = "block";
      hoverBox.style.left = r.left + "px"; hoverBox.style.top = r.top + "px";
      hoverBox.style.width = r.width + "px"; hoverBox.style.height = r.height + "px";
      const shortCls = typeof cls === "string" && cls.trim() ? "." + cls.trim().split(/\s+/).slice(0, 2).join(".") : "";
      hoverTag.textContent = \`\${tagName}\${id ? "#" + id : shortCls} (\${Math.round(r.width)}×\${Math.round(r.height)}) · ↑↓切层级\`;
    }

    function syncChildFrames() {
      const inspectActive = !state.hidden && state.open && state.mode === "inspect" && !state.canvasOpen;
      document.querySelectorAll("iframe").forEach((f) => {
        try { f.contentWindow?.postMessage({ __herdrInspectState: inspectActive }, "*"); } catch {}
      });
    }

    function applyVisibility() {
      const showPanel = !state.hidden && state.open;
      panelEl.style.display = showPanel ? "flex" : "none";
      barEl.style.display = showPanel ? "flex" : "none";
      pinsEl.style.display = state.hidden ? "none" : "block";
      fabWrap.style.display = !state.hidden && !state.open ? "inline-flex" : "none";
      canvasWrap.style.display = state.canvasOpen ? "flex" : "none";
      if (!showPanel || state.canvasOpen) { hoverBox.style.display = "none"; hoverState = null; }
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
          card.innerHTML = \`
            <div class="row" style="justify-content:space-between;">
              <strong style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${escHtml(h.title || h.url || "标注记录")}</strong>
              <button class="btn sm primary">重发</button>
            </div>
            <div style="font-size:11px;color:#475569;word-break:break-all;">\${escHtml(String(h.globalNote || h.url || "").slice(0, 120))}</div>
          \`;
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

    function renderPinsAndList() {
      cntEl.textContent = String(state.annotations.length);
      pinsEl.innerHTML = "";
      listEl.innerHTML = "";
      if (!state.annotations.length) {
        listEl.innerHTML = '<div class="empty">点击页面任意元素添加标注，或点击下方「截图标注」涂鸦。</div>';
        return;
      }
      state.annotations.forEach((a, i) => {
        a.index = i + 1;
        if (a.rect && a.kind === "element") {
          const pin = document.createElement("div");
          pin.className = "pin";
          pin.textContent = String(a.index);
          pin.style.left = Math.max(12, Math.min(window.innerWidth - 12, a.rect.x + 8)) + "px";
          pin.style.top = Math.max(12, Math.min(window.innerHeight - 12, a.rect.y + 8)) + "px";
          pinsEl.appendChild(pin);
        }
        const card = document.createElement("div");
        card.className = "card";
        card.innerHTML = \`
          <div class="row" style="justify-content:space-between;">
            <strong style="font-size:12px;">#\${a.index} \${a.kind === "drawing" ? "截图标注" : "&lt;" + escHtml(a.tag || "el") + "&gt;"}</strong>
            <button class="btn sm danger">删除</button>
          </div>
          \${a.selector ? \`<div style="font-size:10.5px;color:#475569;word-break:break-all;">\${escHtml(a.selector)}</div>\` : ""}
          <textarea placeholder="输入修改说明（例如：间距偏大，改成 12px）…"></textarea>
        \`;
        const ta = card.querySelector("textarea");
        ta.value = a.comment || "";
        ta.addEventListener("input", () => { a.comment = ta.value; });
        card.querySelector("button").addEventListener("click", () => { state.annotations.splice(i, 1); renderPinsAndList(); });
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
          ctx.beginPath();
          ctx.moveTo(d.x2, d.y2);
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

    function closeTextPop() {
      state.pendingTextPt = null;
      textPop.style.display = "none";
      textPopInput.value = "";
    }

    function commitTextPop() {
      const txt = textPopInput.value.trim();
      if (txt && state.pendingTextPt) {
        state.drawings.push({ tool: "text", color: state.color, x1: state.pendingTextPt[0], y1: state.pendingTextPt[1], text: txt });
        redrawCanvas();
      }
      closeTextPop();
    }

    async function openCaptureCanvas() {
      host.style.display = "none";
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      try {
        const res = await callHost("capture_viewport", {});
        host.style.display = "";
        if (!res?.dataUrl) return setStatus("截图失败");
        const img = new Image();
        img.onload = () => {
          baseImg = img;
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          state.drawings = [];
          redrawCanvas();
          state.canvasOpen = true;
          closeTextPop();
          applyVisibility();
        };
        img.src = res.dataUrl;
      } catch (e) {
        host.style.display = "";
        setStatus("截图失败: " + e.message);
      }
    }

    const canvasPt = (ev) => {
      const r = canvas.getBoundingClientRect();
      return [(ev.clientX - r.left) * (canvas.width / r.width), (ev.clientY - r.top) * (canvas.height / r.height), ev.clientX - r.left, ev.clientY - r.top];
    };
    canvas.addEventListener("mousedown", (ev) => {
      const [x, y, lx, ly] = canvasPt(ev);
      if (state.tool === "text") {
        state.pendingTextPt = [x, y];
        textPop.style.left = Math.max(8, lx) + "px";
        textPop.style.top = Math.max(8, ly) + "px";
        textPop.style.display = "flex";
        textPopInput.value = "";
        setTimeout(() => textPopInput.focus(), 10);
        return;
      }
      closeTextPop();
      state.drawingNow = state.tool === "pen"
        ? { tool: "pen", color: state.color, pts: [[x, y]] }
        : { tool: state.tool, color: state.color, x1: x, y1: y, x2: x, y2: y };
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
        hoverState.stack.push(hoverState.el);
        hoverState.el = p;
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
      if (d.__herdrChildPick === "hello") {
        syncChildFrames();
        return;
      }
      if (d.__herdrChildPick === "shortcut") {
        if (d.key === "AltA") window.__herdrAnnotatorSetVisibility(state.hidden || !state.open ? "expand" : "collapse");
        else if (d.key === "Escape") {
          if (state.pendingTextPt) closeTextPop();
          else if (state.canvasOpen) { state.canvasOpen = false; applyVisibility(); }
          else if (state.open) window.__herdrAnnotatorSetVisibility("collapse");
        }
        return;
      }
      if (!state.open || state.mode !== "inspect" || state.canvasOpen) { hoverBox.style.display = "none"; return; }
      const fRect = frameEl ? frameEl.getBoundingClientRect() : { left: 0, top: 0 };
      if (d.__herdrChildPick === "leave") { hoverBox.style.display = "none"; return; }
      if (d.__herdrChildPick === "hover" && d.rect) {
        hoverState = null;
        showHoverBox(
          { left: fRect.left + d.rect.left, top: fRect.top + d.rect.top, width: d.rect.width, height: d.rect.height },
          d.tag || "div", d.id || "", d.classes || "",
        );
        return;
      }
      if (d.__herdrChildPick === "pick" && d.item) {
        const prefix = frameEl ? cssSelector(frameEl) : "iframe";
        const item = {
          ...d.item,
          selector: prefix + " >> " + (d.item.selector || d.item.tag || "div"),
          rect: d.item.rect
            ? {
              x: Math.round(fRect.left + d.item.rect.x),
              y: Math.round(fRect.top + d.item.rect.y),
              w: Math.round(d.item.rect.w),
              h: Math.round(d.item.rect.h),
            }
            : null,
        };
        pushElementAnnotation(item);
      }
    }, sig ? { signal: sig } : undefined);

    const boundSameOriginDocs = new WeakSet();
    const boundIframeEls = new WeakSet();

    function bindSameOriginIframe(frameEl, parentOffsetFn = () => ({ left: 0, top: 0 }), parentPrefix = "") {
      if (!frameEl || frameEl.tagName !== "IFRAME") return;
      if (!boundIframeEls.has(frameEl)) {
        boundIframeEls.add(frameEl);
        frameEl.addEventListener("load", () => {
          bindSameOriginIframe(frameEl, parentOffsetFn, parentPrefix);
          syncChildFrames();
        }, sig ? { signal: sig } : undefined);
      }
      let subDoc = null, subWin = null;
      try { subDoc = frameEl.contentDocument; subWin = frameEl.contentWindow; } catch { return; }
      if (!subDoc || !subWin || boundSameOriginDocs.has(subDoc)) return;
      boundSameOriginDocs.add(subDoc);
      try { subWin.__herdrSameOriginBound = VERSION; } catch {}

      const getOffset = () => {
        const p = parentOffsetFn();
        const r = frameEl.getBoundingClientRect();
        return { left: p.left + r.left, top: p.top + r.top };
      };
      const framePrefix = parentPrefix ? parentPrefix + " >> " + cssSelector(frameEl) : cssSelector(frameEl);

      subDoc.addEventListener("mousemove", (ev) => {
        if (!state.open || state.mode !== "inspect" || state.canvasOpen) { hoverBox.style.display = "none"; hoverState = null; return; }
        const hit = deepElementFromPoint(subDoc, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) { if (!hit) hoverBox.style.display = "none"; return; }
        const off = getOffset();
        const offX = off.left + (hit.offX || 0), offY = off.top + (hit.offY || 0);
        const pref = hit.prefix ? framePrefix + " >> " + hit.prefix : framePrefix;
        hoverState = { el: hit.el, offX, offY, prefix: pref, stack: [] };
        showHoverBox(
          { left: hit.rect.left + off.left, top: hit.rect.top + off.top, width: hit.rect.width, height: hit.rect.height },
          hit.el.tagName.toLowerCase(), hit.el.id || "", typeof hit.el.className === "string" ? hit.el.className : "",
        );
      }, sig ? { capture: true, signal: sig } : true);

      subDoc.addEventListener("mouseleave", () => {
        if (state.open && state.mode === "inspect" && !state.canvasOpen) hoverBox.style.display = "none";
      }, sig ? { signal: sig } : undefined);

      const blockDown = (ev) => {
        if (!state.open || state.mode !== "inspect" || state.canvasOpen) return;
        ev.preventDefault(); ev.stopPropagation();
      };
      subDoc.addEventListener("mousedown", blockDown, sig ? { capture: true, signal: sig } : true);
      subDoc.addEventListener("pointerdown", blockDown, sig ? { capture: true, signal: sig } : true);

      subDoc.addEventListener("click", (ev) => {
        if (!state.open || state.mode !== "inspect" || state.canvasOpen) return;
        const hit = deepElementFromPoint(subDoc, ev.clientX, ev.clientY, host);
        if (!hit || hit.opaqueIframe) return;
        ev.preventDefault(); ev.stopPropagation();
        const off = getOffset();
        const chosen = hoverState?.el || hit.el;
        const rawR = chosen.getBoundingClientRect();
        const offX = hoverState ? hoverState.offX : (off.left + (hit.offX || 0));
        const offY = hoverState ? hoverState.offY : (off.top + (hit.offY || 0));
        const pref = hoverState ? hoverState.prefix : (hit.prefix ? framePrefix + " >> " + hit.prefix : framePrefix);
        pushElementAnnotation(buildElementPayload(chosen, { left: rawR.left + offX, top: rawR.top + offY, width: rawR.width, height: rawR.height }, pref));
      }, sig ? { capture: true, signal: sig } : true);

      subDoc.addEventListener("wheel", (ev) => {
        if (!state.open || state.mode !== "inspect" || state.canvasOpen || !ev.altKey) return;
        if (stepHoverHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
      }, sig ? { capture: true, passive: false, signal: sig } : { capture: true, passive: false });

      subDoc.addEventListener("keydown", (ev) => {
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
          ev.preventDefault();
          window.__herdrAnnotatorSetVisibility(state.hidden || !state.open ? "expand" : "collapse");
        } else if (state.open && state.mode === "inspect" && !state.canvasOpen && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
          if (stepHoverHierarchy(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
        } else if (ev.key === "Escape") {
          if (state.pendingTextPt) closeTextPop();
          else if (state.canvasOpen) { state.canvasOpen = false; applyVisibility(); }
          else if (state.open) window.__herdrAnnotatorSetVisibility("collapse");
        }
      }, sig ? { capture: true, signal: sig } : true);

      subDoc.querySelectorAll("iframe").forEach((childF) => bindSameOriginIframe(childF, getOffset, framePrefix));
    }

    function scanAllIframes() {
      document.querySelectorAll("iframe").forEach((f) => bindSameOriginIframe(f));
      syncChildFrames();
    }
    window.__herdrAnnotatorScanIframes = scanAllIframes;
    scanAllIframes();
    try {
      if (typeof MutationObserver === "function") {
        iframeObserver = new MutationObserver(() => scanAllIframes());
        iframeObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch {}

    const blockTopDown = (ev) => {
      if (!state.open || state.mode !== "inspect" || state.canvasOpen) return;
      if (ev.composedPath?.().includes(host)) return;
      const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
      if (!hit || hit.opaqueIframe) return;
      ev.preventDefault(); ev.stopPropagation();
    };
    document.addEventListener("mousedown", blockTopDown, sig ? { capture: true, signal: sig } : true);
    document.addEventListener("pointerdown", blockTopDown, sig ? { capture: true, signal: sig } : true);

    document.addEventListener("mousemove", (ev) => {
      if (!state.open || state.mode !== "inspect" || state.canvasOpen) { hoverBox.style.display = "none"; hoverState = null; return; }
      if (ev.composedPath?.().includes(host)) { hoverBox.style.display = "none"; return; }
      const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
      if (!hit || hit.opaqueIframe) { if (!hit) hoverBox.style.display = "none"; return; }
      hoverState = { el: hit.el, offX: hit.offX || 0, offY: hit.offY || 0, prefix: hit.prefix || "", stack: [] };
      showHoverBox(hit.rect, hit.el.tagName.toLowerCase(), hit.el.id || "", typeof hit.el.className === "string" ? hit.el.className : "");
    }, sig ? { capture: true, signal: sig } : true);

    document.addEventListener("wheel", (ev) => {
      if (!state.open || state.mode !== "inspect" || state.canvasOpen || !ev.altKey) return;
      if (stepHoverHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
    }, sig ? { capture: true, passive: false, signal: sig } : { capture: true, passive: false });

    document.addEventListener("click", (ev) => {
      if (!state.open || state.mode !== "inspect" || state.canvasOpen) return;
      if (ev.composedPath?.().includes(host)) return;
      const hit = deepElementFromPoint(document, ev.clientX, ev.clientY, host);
      if (!hit || hit.opaqueIframe) return;
      ev.preventDefault(); ev.stopPropagation();
      const chosen = hoverState?.el || hit.el;
      const rawR = chosen.getBoundingClientRect();
      const offX = hoverState ? hoverState.offX : (hit.offX || 0);
      const offY = hoverState ? hoverState.offY : (hit.offY || 0);
      const pref = hoverState ? hoverState.prefix : (hit.prefix || "");
      pushElementAnnotation(buildElementPayload(chosen, { left: rawR.left + offX, top: rawR.top + offY, width: rawR.width, height: rawR.height }, pref));
    }, sig ? { capture: true, signal: sig } : true);

    root.addEventListener("click", async (ev) => {
      const btn = ev.target?.closest?.("button");
      if (!btn) return;
      const mode = btn.getAttribute("data-mode");
      if (mode) {
        state.mode = mode;
        root.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-mode") === mode));
        if (mode !== "inspect") { hoverBox.style.display = "none"; hoverState = null; }
        syncChildFrames();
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
        state.view = view;
        applyView();
        if (view === "history") refreshHistory();
        return;
      }
      const act = btn.getAttribute("data-act");
      if (act === "expand") window.__herdrAnnotatorSetVisibility("expand");
      else if (act === "close") window.__herdrAnnotatorSetVisibility("collapse");
      else if (act === "hide") window.__herdrAnnotatorSetVisibility("hide");
      else if (act === "clear") { state.annotations = []; state.screenshotDataUrl = ""; renderPinsAndList(); }
      else if (act === "capture") openCaptureCanvas();
      else if (act === "undo-draw") { state.drawings.pop(); redrawCanvas(); }
      else if (act === "cancel-draw") { closeTextPop(); state.canvasOpen = false; applyVisibility(); }
      else if (act === "commit-text") commitTextPop();
      else if (act === "cancel-text") closeTextPop();
      else if (act === "save-draw") {
        closeTextPop();
        state.screenshotDataUrl = canvas.toDataURL("image/png");
        state.annotations.push({ kind: "drawing", shape: state.drawings.map((d) => d.tool).join("+") || "screenshot", comment: "" });
        state.canvasOpen = false;
        applyVisibility();
        renderPinsAndList();
      } else if (act === "submit") {
        if (state.submitting) return;
        state.submitting = true;
        setStatus("正在保存截图并提交给 Agent…");
        try {
          if (!state.screenshotDataUrl) {
            host.style.display = "none";
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const cap = await callHost("capture_viewport", {}).catch(() => null);
            host.style.display = "";
            if (cap?.dataUrl) state.screenshotDataUrl = cap.dataUrl;
          }
          const res = await callHost("submit_to_agent", {
            terminal: state.selectedAgent || agentSel.value,
            url: location.href,
            title: document.title,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            annotations: state.annotations,
            globalNote: globalNote.value,
            screenshotBase64: state.screenshotDataUrl,
          });
          setStatus("✓ 已发送给 Agent (" + (res?.terminal || "ok") + ")");
        } catch (e) { setStatus("发送失败: " + e.message); }
        finally { state.submitting = false; }
      }
    });
    q(".color-pick")?.addEventListener("input", (ev) => { state.color = ev.target.value; });

    document.addEventListener("keydown", (ev) => {
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
        ev.preventDefault();
        window.__herdrAnnotatorSetVisibility(state.hidden || !state.open ? "expand" : "collapse");
      } else if (state.open && state.mode === "inspect" && !state.canvasOpen && (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
        if (stepHoverHierarchy(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
      } else if (ev.key === "Escape") {
        if (state.pendingTextPt) closeTextPop();
        else if (state.canvasOpen) { state.canvasOpen = false; applyVisibility(); }
        else if (state.open) window.__herdrAnnotatorSetVisibility("collapse");
      }
    }, sig ? { capture: true, signal: sig } : true);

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
    window.__herdrAnnotatorToggle = (show) => window.__herdrAnnotatorSetVisibility(
      typeof show === "boolean" ? (show ? "expand" : "collapse") : "toggle"
    );
    applyVisibility();
    applyView();
    return true;
  }

  if (!mount()) {
    const preAc = typeof AbortController === "function" ? new AbortController() : null;
    const prevCleanup = window.__herdrAnnotatorCleanup;
    window.__herdrAnnotatorCleanup = () => {
      try { preAc?.abort(); } catch {}
      try { prevCleanup?.(); } catch {}
    };
    document.addEventListener("DOMContentLoaded", () => { mount(); }, preAc ? { once: true, signal: preAc.signal } : { once: true });
  }
  return "injected-v4";
})();`;

export const CHILD_FRAME_PICKER_SCRIPT = `(() => {
  const VERSION = ${OVERLAY_VERSION};
  if (window === window.top) return "top-frame-skip";
  if (window.__herdrSameOriginBound === VERSION) return "same-origin-handled";
  if (window.__herdrChildPickerVersion === VERSION) {
    try { window.top.postMessage({ __herdrChildPick: "hello" }, "*"); } catch {}
    return "child-already-loaded";
  }
  try { window.__herdrChildPickerCleanup?.(); } catch {}
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  const sig = ac?.signal;
  window.__herdrChildPickerCleanup = () => { try { ac?.abort(); } catch {} };
  window.__herdrChildPickerVersion = VERSION;

  let active = false;
  let currentEl = null;
  let childStack = [];

  function cssSel(el) {
    if (!el || el.nodeType !== 1) return "";
    const esc = (s) => (window.CSS?.escape ? CSS.escape(s) : s);
    if (el.id) return "#" + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift("#" + esc(cur.id)); break; }
      const cls = [...(cur.classList || [])].filter((c) => c && !/^(hover|focus|active)$/.test(c)).slice(0, 2);
      if (cls.length) seg += "." + cls.map(esc).join(".");
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.tagName === cur.tagName);
        if (same.length > 1) seg += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(seg);
      cur = parent;
    }
    return parts.join(" > ");
  }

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
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        classes: typeof el.className === "string" ? el.className : "",
        selector: cssSel(el),
      }, "*");
    } catch {}
  }

  function stepHierarchy(dir) {
    if (!currentEl) return false;
    if (dir < 0) {
      const p = currentEl.parentElement;
      if (!p || p === document.documentElement) return false;
      childStack.push(currentEl);
      currentEl = p;
    } else {
      const next = childStack.pop() || currentEl.firstElementChild;
      if (!next) return false;
      currentEl = next;
    }
    emitHover(currentEl);
    return true;
  }

  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (d && typeof d === "object" && typeof d.__herdrInspectState === "boolean") {
      active = d.__herdrInspectState;
      if (!active) { currentEl = null; childStack = []; }
    }
  }, sig ? { signal: sig } : undefined);

  document.addEventListener("mousemove", (ev) => {
    if (!active) return;
    const el = deepHit(ev.clientX, ev.clientY);
    if (!el) return;
    currentEl = el;
    childStack = [];
    emitHover(el);
  }, sig ? { capture: true, signal: sig } : true);

  document.addEventListener("mouseleave", () => {
    if (!active) return;
    try { window.top.postMessage({ __herdrChildPick: "leave" }, "*"); } catch {}
  }, sig ? { signal: sig } : undefined);

  document.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
      ev.preventDefault();
      try { window.top.postMessage({ __herdrChildPick: "shortcut", key: "AltA" }, "*"); } catch {}
      return;
    }
    if (ev.key === "Escape") {
      try { window.top.postMessage({ __herdrChildPick: "shortcut", key: "Escape" }, "*"); } catch {}
      return;
    }
    if (!active) return;
    if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      if (stepHierarchy(ev.key === "ArrowUp" ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
    }
  }, sig ? { capture: true, signal: sig } : true);

  const blockChildDown = (ev) => {
    if (!active) return;
    ev.preventDefault(); ev.stopPropagation();
  };
  document.addEventListener("mousedown", blockChildDown, sig ? { capture: true, signal: sig } : true);
  document.addEventListener("pointerdown", blockChildDown, sig ? { capture: true, signal: sig } : true);

  document.addEventListener("wheel", (ev) => {
    if (!active || !ev.altKey) return;
    if (stepHierarchy(ev.deltaY < 0 ? -1 : 1)) { ev.preventDefault(); ev.stopPropagation(); }
  }, sig ? { capture: true, passive: false, signal: sig } : { capture: true, passive: false });

  document.addEventListener("click", (ev) => {
    if (!active) return;
    const el = currentEl || deepHit(ev.clientX, ev.clientY);
    if (!el) return;
    ev.preventDefault(); ev.stopPropagation();
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    try {
      window.top.postMessage({
        __herdrChildPick: "pick",
        item: {
          kind: "element",
          selector: cssSel(el),
          tag: el.tagName.toLowerCase(),
          id: el.id || "",
          classes: typeof el.className === "string" ? el.className : "",
          text: (el.innerText || el.textContent || "").trim().slice(0, 160),
          component: el.getAttribute?.("data-component") || el.getAttribute?.("data-testid") || "",
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding, margin: cs.margin },
          outerHtml: (el.outerHTML || "").slice(0, 500),
          comment: "",
        },
      }, "*");
    } catch {}
  }, sig ? { capture: true, signal: sig } : true);

  try { window.top.postMessage({ __herdrChildPick: "hello" }, "*"); } catch {}
  return "child-injected-v3";
})();`;
