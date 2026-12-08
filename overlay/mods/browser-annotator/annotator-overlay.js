// Self-contained Shadow-DOM Annotator Overlay injected into live pages via CDP Runtime.addBinding.
// Zero external CDN dependencies, zero host-CSS pollution, bypasses strict site CSP/CORS.

export const OVERLAY_SCRIPT = `(() => {
  if (window.__herdrAnnotatorLoaded) {
    window.__herdrAnnotatorToggle?.(true);
    return "already-loaded";
  }
  window.__herdrAnnotatorLoaded = true;

  const state = {
    open: false, // Starts collapsed as a clean corner pill inside every opened HTML/web page!
    hidden: false, // When true, hides corner pill & overlay completely (restore via Alt+A or top toolbar)
    view: "annotate", // "annotate" | "history"
    mode: "inspect", // "inspect" | "draw" | "idle"
    tool: "rect", // "rect" | "arrow" | "pen" | "text"
    color: "#ef4444",
    annotations: [],
    history: [],
    agents: [],
    selectedAgent: "",
    screenshotDataUrl: "",
    drawings: [],
    drawingNow: null,
    submitting: false,
  };

  let reqSeq = 0;
  const pending = new Map();
  window.__herdrAnnotatorReply = (raw) => {
    try {
      const msg = typeof raw === "string" ? JSON.parse(raw) : raw;
      const p = pending.get(msg.reqId);
      if (!p) return;
      pending.delete(msg.reqId);
      if (msg.error) p.rej(new Error(msg.error));
      else p.res(msg.data);
    } catch {}
  };
  function callHost(action, payload = {}) {
    return new Promise((res, rej) => {
      if (typeof window.__herdrAnnotatorBridge !== "function") {
        return rej(new Error("Herdr CDP bridge unavailable"));
      }
      const reqId = "r" + (++reqSeq);
      pending.set(reqId, { res, rej });
      window.__herdrAnnotatorBridge(JSON.stringify({ reqId, action, payload }));
      setTimeout(() => { if (pending.has(reqId)) { pending.delete(reqId); rej(new Error("Bridge timeout")); } }, 20000);
    });
  }

  function cssSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      let seg = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift("#" + CSS.escape(cur.id)); break; }
      const cls = [...cur.classList].filter((c) => c && !/^(hover|focus|active)$/.test(c)).slice(0, 2);
      if (cls.length) seg += "." + cls.map((c) => CSS.escape(c)).join(".");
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
      if (k === "__vueParentComponent") {
        return el[k]?.type?.name || el[k]?.type?.__name || "";
      }
    }
    return el.getAttribute?.("data-component") || el.getAttribute?.("data-testid") || "";
  }

  const host = document.createElement("div");
  host.id = "__herdr_annotator_host";
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
  const root = host.attachShadow({ mode: "open" });
  document.documentElement.appendChild(host);

  root.innerHTML = \`
    <style>
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; }
      .hover-box { position:fixed; pointer-events:none; border:2px solid #2563eb; background:rgba(37,99,235,0.12); border-radius:4px; display:none; transition:all 40ms ease-out; }
      .hover-tag { position:absolute; top:-22px; left:0; background:#1e293b; color:#fff; font-size:11px; padding:2px 6px; border-radius:4px; white-space:nowrap; max-width:340px; overflow:hidden; text-overflow:ellipsis; }
      .pin { position:fixed; pointer-events:auto; width:22px; height:22px; margin:-11px 0 0 -11px; border-radius:11px; background:#ef4444; color:#fff; font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 8px rgba(0,0,0,0.3); cursor:pointer; border:2px solid #fff; }
      .bar { position:fixed; bottom:16px; left:50%; transform:translateX(-50%); pointer-events:auto; display:flex; align-items:center; gap:6px; padding:6px 10px; background:#ffffff; color:#0f172a; border:1px solid #cbd5e1; border-radius:12px; box-shadow:0 10px 30px rgba(15,23,42,0.18); font-size:12px; }
      .btn { border:1px solid #e2e8f0; background:#f8fafc; color:#0f172a; padding:5px 9px; border-radius:7px; cursor:pointer; font-size:12px; font-weight:500; white-space:nowrap; }
      .btn:hover { background:#e2e8f0; }
      .btn.on { background:#2563eb; color:#fff; border-color:#2563eb; }
      .btn.primary { background:#0f172a; color:#fff; border-color:#0f172a; }
      .btn.danger { color:#dc2626; }
      .panel { position:fixed; top:14px; right:14px; width:340px; max-height:calc(100vh - 90px); pointer-events:auto; display:flex; flex-direction:column; background:#ffffff; color:#0f172a; border:1px solid #cbd5e1; border-radius:12px; box-shadow:0 12px 32px rgba(15,23,42,0.18); overflow:hidden; }
      .phead { padding:10px 12px; border-bottom:1px solid #e2e8f0; display:flex; align-items:center; justify-content:space-between; font-weight:600; font-size:13px; background:#f8fafc; }
      .plist { overflow:auto; padding:8px; display:flex; flex-direction:column; gap:8px; max-height:340px; }
      .card { border:1px solid #e2e8f0; border-radius:8px; padding:8px; background:#f8fafc; display:flex; flex-direction:column; gap:5px; }
      .card textarea { width:100%; min-height:48px; border:1px solid #cbd5e1; border-radius:6px; padding:6px; font-size:12px; resize:vertical; background:#fff; color:#0f172a; }
      .pfoot { padding:10px; border-top:1px solid #e2e8f0; display:flex; flex-direction:column; gap:6px; background:#f8fafc; }
      .pfoot select, .pfoot textarea { width:100%; border:1px solid #cbd5e1; border-radius:6px; padding:6px; font-size:12px; background:#fff; color:#0f172a; }
      .canvas-wrap { position:fixed; inset:0; pointer-events:auto; background:rgba(15,23,42,0.72); display:none; align-items:center; justify-content:center; flex-direction:column; gap:10px; }
      .canvas-wrap.show { display:flex; }
      canvas { max-width:92vw; max-height:80vh; border:2px solid #fff; border-radius:8px; background:#fff; cursor:crosshair; }
      .status { font-size:11px; color:#2563eb; padding:0 6px; }
      .fab-wrap { position:fixed; bottom:16px; right:16px; pointer-events:auto; display:inline-flex; align-items:center; border-radius:999px; background:#0f172a; color:#fff; border:1px solid #334155; box-shadow:0 6px 20px rgba(15,23,42,0.28); opacity:0.88; transition:opacity 120ms; overflow:hidden; }
      .fab-wrap:hover { opacity:1; }
      .fab-main { border:none; background:transparent; color:#fff; padding:7px 10px 7px 12px; cursor:pointer; font-size:12px; font-weight:600; display:inline-flex; align-items:center; gap:5px; }
      .fab-close { border:none; border-left:1px solid #334155; background:transparent; color:#94a3b8; padding:7px 10px 7px 8px; cursor:pointer; font-size:13px; line-height:1; }
      .fab-close:hover { color:#fff; background:rgba(255,255,255,0.08); }
      .hlist { overflow:auto; padding:8px; display:flex; flex-direction:column; gap:8px; max-height:420px; }
      .vtab { border:none; background:transparent; color:#64748b; padding:3px 7px; border-radius:6px; cursor:pointer; font-size:12px; font-weight:600; }
      .vtab.on { background:#e2e8f0; color:#0f172a; }
      .hidden { display:none !important; }
    </style>
    <div class="hover-box"><div class="hover-tag"></div></div>
    <div class="pins"></div>
    <div class="fab-wrap">
      <button class="fab-main" data-act="expand" title="展开元素与截图标注 (⌥A / Alt+A)">🎯 标注</button>
      <button class="fab-close" data-act="hide" title="关闭标注浮层 (按 ⌥A / Alt+A 重新打开)">×</button>
    </div>
    <div class="panel hidden">
      <div class="phead">
        <div style="display:flex;align-items:center;gap:4px;">
          <button class="vtab on" data-view="annotate">标注 (<span class="cnt">0</span>)</button>
          <button class="vtab" data-view="history">历史</button>
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          <button class="btn" data-act="close" style="padding:3px 7px;font-size:11px;">收起</button>
          <button class="btn danger" data-act="hide" style="padding:3px 7px;font-size:11px;" title="彻底隐藏胶囊，按 ⌥A / Alt+A 恢复">关闭</button>
        </div>
      </div>
      <div class="plist"></div>
      <div class="hlist hidden"></div>
      <div class="pfoot">
        <select class="agent-sel"><option value="">正在加载 Herdr Agent…</option></select>
        <textarea class="global-note" rows="2" placeholder="可选：补充整体修复要求…"></textarea>
        <div style="display:flex;gap:6px;">
          <button class="btn" data-act="clear" style="flex:0 0 auto;">清空</button>
          <button class="btn primary" data-act="submit" style="flex:1;">🤖 提交给 Agent 修复</button>
        </div>
        <div class="status"></div>
      </div>
    </div>
    <div class="canvas-wrap">
      <div style="display:flex;gap:6px;background:#fff;padding:6px 10px;border-radius:10px;align-items:center;">
        <button class="btn on" data-tool="rect">▭ 矩形</button>
        <button class="btn" data-tool="arrow">↗ 箭头</button>
        <button class="btn" data-tool="pen">✎ 画笔</button>
        <button class="btn" data-tool="text">T 文字</button>
        <input type="color" class="color-pick" value="#ef4444" style="width:28px;height:26px;border:none;cursor:pointer;"/>
        <button class="btn" data-act="undo-draw">撤销</button>
        <button class="btn primary" data-act="save-draw">✓ 保存截图标注</button>
        <button class="btn" data-act="cancel-draw">取消</button>
      </div>
      <canvas class="draw-canvas"></canvas>
    </div>
    <div class="bar hidden">
      <button class="btn on" data-mode="inspect">🎯 选元素</button>
      <button class="btn" data-act="capture">✏️ 截图标注</button>
      <button class="btn" data-mode="idle">👆 正常浏览</button>
      <button class="btn primary" data-act="submit">🤖 发给 Agent</button>
    </div>
  \`;

  const hoverBox = root.querySelector(".hover-box");
  const hoverTag = root.querySelector(".hover-tag");
  const pinsEl = root.querySelector(".pins");
  const fabWrap = root.querySelector(".fab-wrap");
  const panelEl = root.querySelector(".panel");
  const barEl = root.querySelector(".bar");
  const listEl = root.querySelector(".plist");
  const histEl = root.querySelector(".hlist");
  const footEl = root.querySelector(".pfoot");
  const cntEl = root.querySelector(".cnt");
  const agentSel = root.querySelector(".agent-sel");
  const globalNote = root.querySelector(".global-note");
  const statusEl = root.querySelector(".status");
  const canvasWrap = root.querySelector(".canvas-wrap");
  const canvas = root.querySelector(".draw-canvas");
  const ctx = canvas.getContext("2d");
  let baseImg = null;

  function setStatus(msg) { statusEl.textContent = msg || ""; }

  async function refreshAgents() {
    try {
      const agents = await callHost("list_agents", {});
      state.agents = Array.isArray(agents) ? agents : [];
      agentSel.innerHTML = state.agents.length
        ? state.agents.map((a) => \`<option value="\${a.terminal}">\${a.label}</option>\`).join("")
        : '<option value="">未找到活跃 Agent 终端</option>';
      if (state.agents[0]) state.selectedAgent = state.agents[0].terminal;
    } catch (e) { setStatus("读取 Agent 列表失败: " + e.message); }
  }

  async function refreshHistory() {
    try {
      const items = await callHost("list_history", { limit: 15 });
      state.history = Array.isArray(items) ? items : [];
      histEl.innerHTML = "";
      if (!state.history.length) {
        histEl.innerHTML = '<div style="font-size:12px;color:#64748b;padding:12px 4px;">暂无历史标注提交记录</div>';
        return;
      }
      state.history.forEach((h) => {
        const card = document.createElement("div");
        card.className = "card";
        card.innerHTML = \`
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${(h.title || h.url || "标注记录").replace(/</g, "&lt;")}</strong>
            <button class="btn primary" style="padding:2px 8px;font-size:11px;flex:none;">重发</button>
          </div>
          <div style="font-size:11px;color:#475569;word-break:break-all;">\${String(h.globalNote || h.url || "").slice(0, 120).replace(/</g, "&lt;")}</div>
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
        <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;">
          <strong style="font-size:12px;">#\${a.index} \${a.kind === "drawing" ? "截图标注" : "&lt;" + (a.tag || "el") + "&gt;"}</strong>
          <button class="btn danger" style="padding:2px 6px;font-size:11px;">删除</button>
        </div>
        \${a.selector ? \`<div style="font-size:10.5px;color:#475569;word-break:break-all;">\${a.selector}</div>\` : ""}
        <textarea placeholder="输入修改说明（例如：间距偏大，改成 12px）…"></textarea>
      \`;
      const ta = card.querySelector("textarea");
      ta.value = a.comment || "";
      ta.addEventListener("input", () => { a.comment = ta.value; });
      card.querySelector("button").addEventListener("click", () => {
        state.annotations.splice(i, 1);
        renderPinsAndList();
      });
      listEl.appendChild(card);
    });
  }

  function redrawCanvas() {
    if (!baseImg) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(baseImg, 0, 0, canvas.width, canvas.height);
    for (const d of state.drawings) {
      ctx.strokeStyle = d.color; ctx.fillStyle = d.color; ctx.lineWidth = 3;
      if (d.tool === "rect") {
        ctx.strokeRect(d.x1, d.y1, d.x2 - d.x1, d.y2 - d.y1);
      } else if (d.tool === "arrow") {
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
        ctx.font = "bold 18px -apple-system, sans-serif";
        ctx.fillText(d.text, d.x1, d.y1);
      }
    }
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
        canvasWrap.classList.add("show");
      };
      img.src = res.dataUrl;
    } catch (e) {
      host.style.display = "";
      setStatus("截图失败: " + e.message);
    }
  }

  const canvasPt = (ev) => {
    const r = canvas.getBoundingClientRect();
    return [(ev.clientX - r.left) * (canvas.width / r.width), (ev.clientY - r.top) * (canvas.height / r.height)];
  };
  canvas.addEventListener("mousedown", (ev) => {
    const [x, y] = canvasPt(ev);
    if (state.tool === "text") {
      const txt = window.prompt("输入标注文字:");
      if (txt) { state.drawings.push({ tool: "text", color: state.color, x1: x, y1: y, text: txt }); redrawCanvas(); }
      return;
    }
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
  window.addEventListener("mouseup", () => { state.drawingNow = null; });

  document.addEventListener("mousemove", (ev) => {
    if (!state.open || state.mode !== "inspect" || canvasWrap.classList.contains("show")) { hoverBox.style.display = "none"; return; }
    if (ev.composedPath().includes(host)) { hoverBox.style.display = "none"; return; }
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || el === host) { hoverBox.style.display = "none"; return; }
    const r = el.getBoundingClientRect();
    hoverBox.style.display = "block";
    hoverBox.style.left = r.left + "px"; hoverBox.style.top = r.top + "px";
    hoverBox.style.width = r.width + "px"; hoverBox.style.height = r.height + "px";
    hoverTag.textContent = \`\${el.tagName.toLowerCase()}\${el.id ? "#" + el.id : ""} (\${Math.round(r.width)}×\${Math.round(r.height)})\`;
  }, true);

  document.addEventListener("click", (ev) => {
    if (!state.open || state.mode !== "inspect" || canvasWrap.classList.contains("show")) return;
    if (ev.composedPath().includes(host)) return;
    ev.preventDefault(); ev.stopPropagation();
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || el === host) return;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    state.annotations.push({
      kind: "element",
      selector: cssSelector(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || "",
      classes: typeof el.className === "string" ? el.className : "",
      text: (el.innerText || el.textContent || "").trim().slice(0, 160),
      component: detectComponent(el),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      styles: { color: cs.color, background: cs.backgroundColor, fontSize: cs.fontSize, display: cs.display, padding: cs.padding, margin: cs.margin },
      outerHtml: (el.outerHTML || "").slice(0, 500),
      comment: "",
    });
    renderPinsAndList();
    setTimeout(() => listEl.querySelectorAll("textarea")[state.annotations.length - 1]?.focus(), 20);
  }, true);

  root.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button");
    if (!btn) return;
    const mode = btn.getAttribute("data-mode");
    if (mode) {
      state.mode = mode;
      root.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-mode") === mode));
      if (mode !== "inspect") hoverBox.style.display = "none";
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
      root.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-view") === view));
      listEl.classList.toggle("hidden", view !== "annotate");
      footEl.classList.toggle("hidden", view !== "annotate");
      histEl.classList.toggle("hidden", view !== "history");
      if (view === "history") refreshHistory();
      return;
    }
    const act = btn.getAttribute("data-act");
    if (act === "expand") { window.__herdrAnnotatorSetVisibility("expand"); }
    else if (act === "close") { window.__herdrAnnotatorSetVisibility("collapse"); }
    else if (act === "hide") { window.__herdrAnnotatorSetVisibility("hide"); }
    else if (act === "clear") { state.annotations = []; state.screenshotDataUrl = ""; renderPinsAndList(); }
    else if (act === "capture") { openCaptureCanvas(); }
    else if (act === "undo-draw") { state.drawings.pop(); redrawCanvas(); }
    else if (act === "cancel-draw") { canvasWrap.classList.remove("show"); }
    else if (act === "save-draw") {
      state.screenshotDataUrl = canvas.toDataURL("image/png");
      state.annotations.push({ kind: "drawing", shape: state.drawings.map((d) => d.tool).join("+") || "screenshot", comment: "" });
      canvasWrap.classList.remove("show");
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
      } catch (e) {
        setStatus("发送失败: " + e.message);
      } finally {
        state.submitting = false;
      }
    }
  });
  root.querySelector(".color-pick").addEventListener("input", (ev) => { state.color = ev.target.value; });

  document.addEventListener("keydown", (ev) => {
    if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.code === "KeyA") {
      ev.preventDefault();
      window.__herdrAnnotatorSetVisibility(state.hidden || !state.open ? "expand" : "collapse");
    }
  }, true);

  window.__herdrAnnotatorSetVisibility = (mode) => {
    if (mode === "hide") {
      state.hidden = true;
      state.open = false;
    } else if (mode === "expand") {
      state.hidden = false;
      state.open = true;
    } else if (mode === "collapse") {
      state.hidden = false;
      state.open = false;
    } else {
      if (state.hidden) { state.hidden = false; state.open = true; }
      else { state.open = !state.open; }
    }
    panelEl.classList.toggle("hidden", state.hidden || !state.open);
    barEl.classList.toggle("hidden", state.hidden || !state.open);
    pinsEl.classList.toggle("hidden", state.hidden);
    fabWrap.classList.toggle("hidden", state.hidden || state.open);
    if (state.hidden || !state.open) hoverBox.style.display = "none";
    else {
      refreshAgents();
      if (state.view === "history") refreshHistory();
    }
    return { open: state.open, hidden: state.hidden };
  };

  window.__herdrAnnotatorToggle = (show) => window.__herdrAnnotatorSetVisibility(
    typeof show === "boolean" ? (show ? "expand" : "collapse") : "toggle"
  );
  return "injected";
})();`;
