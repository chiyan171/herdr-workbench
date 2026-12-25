// A small web page for Node: just enough of a DOM to run, unchanged, the scripts that Herdr puts into pages.
import vm from "node:vm";

const VOID = /^(input|img|br|meta|link)$/i;
const split = (s, sep) => { // at `sep`, but not inside brackets
  const out = [""]; let deep = 0;
  for (const c of s) { if ("([".includes(c)) deep++; if (")]".includes(c)) deep--; if (c === sep && !deep) out.push(""); else out[out.length - 1] += c; }
  return out.map((x) => x.trim()).filter(Boolean);
};
const IDENT = "(?:[\\w-]|[^\\x00-\\x7f]|\\\\.)+", plain = (s) => s.replace(/\\(.)/g, "$1");
const PART = new RegExp(`^(?:(\\*|${IDENT})|#(${IDENT})|\\.(${IDENT})|\\[([\\w-]+)(?:=["']?([^\\]"']*)["']?)?\\]|:(not|is|nth-of-type)\\(((?:[^()]|\\([^()]*\\))*)\\)|:(checked|disabled))`);
function fits(el, one) {
  for (let s = one, m; s; s = s.slice(m[0].length)) {
    m = PART.exec(s);
    if (!m) throw new Error(`selector ${one}`);
    const [, tag, id, cls, attr, value, fn, arg, state] = m;
    if (tag && tag !== "*" && tag.toLowerCase() !== el.localName) return false;
    if (id && el.id !== plain(id)) return false;
    if (cls && ![...el.classList].includes(plain(cls))) return false;
    if (attr && (value === undefined ? !el.hasAttribute(attr) : el.getAttribute(attr) !== value)) return false;
    if (state && !(el[state] || (state === "disabled" && el.closest("fieldset[disabled]")))) return false;
    if (fn === "not" && matches(el, arg)) return false;
    if (fn === "is" && !matches(el, arg)) return false;
    if (fn === "nth-of-type" && [...el.parentNode.children].filter((x) => x.localName === el.localName).indexOf(el) !== arg - 1) return false;
  }
  return true;
}
function matches(el, css) {
  return split(css, ",").some((path) => {
    const steps = path.replace(/,\s+/g, ",").split(/\s*(>)\s*|\s+/).filter(Boolean);
    const from = (at, i) => {
      if (!fits(at, steps[i])) return false;
      if (i === 0) return true;
      if (steps[i - 1] === ">") return Boolean(at.parentElement) && from(at.parentElement, i - 2);
      for (let up = at.parentElement; up; up = up.parentElement) if (from(up, i - 1)) return true;
      return false;
    };
    return from(el, steps.length - 1);
  });
}

export class EventTarget_ {
  heard = [];
  addEventListener(type, fn, how = {}) {
    const o = typeof how === "object" ? how : { capture: how };
    if (o.signal?.aborted || this.heard.some((l) => l.type === type && l.fn === fn && l.capture === Boolean(o.capture))) return;
    const l = { type, fn, capture: Boolean(o.capture), once: o.once };
    this.heard.push(l);
    o.signal?.addEventListener("abort", () => { this.heard = this.heard.filter((x) => x !== l); }, { once: true });
  }
  removeEventListener(type, fn) { this.heard = this.heard.filter((l) => l.type !== type || l.fn !== fn); }
  listening(type) { return this.heard.filter((l) => !type || l.type === type).length; }
  hear(ev, capture) { for (const l of [...this.heard]) if (l.type === ev.type && l.capture === capture && !ev.stopped) { if (l.once) this.heard = this.heard.filter((x) => x !== l); ev.currentTarget = this; l.fn.call(this, ev); } }
  dispatchEvent(ev) { return deliver(this, ev, false); }
}
const outOf = (n) => n.parentNode ?? n.host ?? (n instanceof Document ? n.defaultView : null);
const within = (n, root) => { for (let at = n; at; at = outOf(at)) if (at === root) return true; return false; };
function deliver(target, ev, trusted) {
  const path = [];
  for (let n = target; n; n = ev.composed === false && n instanceof ShadowRoot ? null : outOf(n)) path.push(n);
  Object.defineProperty(ev, "isTrusted", { value: trusted, configurable: true });
  ev.target = target;
  ev.composedPath = () => path.filter((n) => !path.some((r) => r instanceof ShadowRoot && r.mode === "closed" && within(n, r) && !within(ev.currentTarget, r)));
  for (const n of [...path].reverse()) n.hear(ev, true);
  for (const n of path) if (n === target || ev.bubbles !== false) n.hear(ev, false);
  return !ev.prevented;
}
export class Event_ {
  constructor(type, init = {}) { Object.assign(this, { bubbles: false, composed: false }, init, { type }); }
  preventDefault() { this.prevented = true; }
  stopPropagation() { this.stopped = true; }
}
/** The person does this to the page: no script of the page can. */
export const does = (target, type, init = {}) => { const ev = new Event_(type, { bubbles: true, composed: true, ...init }); deliver(target, ev, true); return ev; };

export class Node_ extends EventTarget_ {
  static TEXT_NODE = 3; static ELEMENT_NODE = 1;
  nodes = []; parentNode = null;
  get childNodes() { return this.nodes; } set childNodes(all) { this.nodes = all; }
  get nodeType() { return 1; }
  get parentElement() { return this.parentNode instanceof HTMLElement ? this.parentNode : null; }
  get children() { return this.childNodes.filter((n) => n instanceof HTMLElement); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get nodeName() { return this.tagName ?? "#text"; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(s) { for (const c of this.childNodes) c.parentNode = null; this.childNodes = []; if (s) this.appendChild(new Text(String(s))); }
  getRootNode() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
  get isConnected() { let n = this; while (outOf(n) && !(n instanceof Document)) n = outOf(n); return n instanceof Document; }
  contains(o) { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  appendChild(c) { c.remove(); c.parentNode = this; this.childNodes.push(c); this.page?.added(this, c); return c; }
  append(...all) { for (const c of all) this.appendChild(typeof c === "string" ? new Text(c) : c); }
  remove() { const p = this.parentNode; if (p) { p.childNodes = p.childNodes.filter((n) => n !== this); this.parentNode = null; } }
  replaceWith(n) { const p = this.parentNode, at = p.childNodes.indexOf(this); p.childNodes[at] = n; n.parentNode = p; this.parentNode = null; }
  get page() { let n = this; while (outOf(n) && !(n instanceof Document)) n = outOf(n); return n instanceof Document ? n.defaultView : null; }
  querySelectorAll(css) { const out = []; const go = (n) => { for (const c of n.children) { if (matches(c, css)) out.push(c); go(c); } }; go(this); return out; }
  querySelector(css) { return this.querySelectorAll(css)[0] ?? null; }
  getElementById(id) { return this.querySelector(`#${escape(id)}`); }
  elementFromPoint(x, y) {
    let hit = null; const go = (n) => { for (const c of n.children) { const r = c.rect; if (r && x >= r.left && y >= r.top && x < r.left + r.width && y < r.top + r.height) hit = c; go(c); } };
    go(this); return hit;
  }
}
export class Text extends Node_ { constructor(data) { super(); this.data = data; } get nodeType() { return 3; } get textContent() { return this.data; } }
const escape = (s) => String(s).replace(/[^\w-]/g, "\\$&");
const isOn = (v) => v !== null && v !== "false";

export class HTMLElement extends Node_ {
  attrs = new Map(); style = {}; css = {}; rect = null; scrollIntoView() {} focus() { this.page.document.activeElement = this; } blur() {}
  constructor(tag) { super(); this.localName = tag; this.tagName = tag.toUpperCase(); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  setAttribute(k, v) { const was = this.getAttribute(k); this.attrs.set(k, String(v)); if (k === "style") this.page?.broke("style attribute"); this.page?.renamed(this, k, was); }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  get title() { return this.getAttribute("title") ?? ""; } get placeholder() { return this.getAttribute("placeholder") ?? ""; } get alt() { return this.getAttribute("alt") ?? ""; } get src() { return this.getAttribute("src") ?? ""; }
  removeAttribute(k) { this.attrs.delete(k); }
  get id() { return this.getAttribute("id") ?? ""; } set id(v) { this.setAttribute("id", v); }
  get className() { return this.getAttribute("class") ?? ""; } set className(v) { this.setAttribute("class", v); }
  get classList() {
    const all = this.className.split(/\s+/).filter(Boolean);
    all.contains = (c) => all.includes(c);
    all.toggle = (c, on = !all.includes(c)) => { this.className = [...all.filter((x) => x !== c), ...(on ? [c] : [])].join(" "); };
    return all;
  }
  get hidden() { return this.hasAttribute("hidden"); } set hidden(v) { if (v) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
  get inline() { return (this.css.display ?? this.page?.getComputedStyle(this).display ?? "block").startsWith("inline"); }
  get innerText() {
    if (this.css.display === "none" || /^(script|style|input|select|textarea)$/.test(this.localName)) return "";
    return this.childNodes.map((n) => (!(n instanceof HTMLElement) ? n.textContent : n.localName === "br" ? "\n" : n.inline ? n.innerText : `\n${n.innerText}\n`)).join("").replace(/\n{2,}/g, "\n").replace(/^\n|\n$/g, "");
  }
  get isContentEditable() { for (let n = this; n instanceof HTMLElement; n = n.parentNode) if (isOn(n.getAttribute("contenteditable"))) return true; return false; }
  get outerHTML() { return `<${this.localName}${[...this.attrs].map(([k, v]) => ` ${k}="${v}"`).join("")}>${this.textContent}</${this.localName}>`; }
  get ownerDocument() { return this.page?.document ?? null; }
  get shadowRoot() { return this.shadow?.mode === "open" ? this.shadow : null; }
  get assignedSlot() { return null; }
  attachShadow({ mode }) { this.shadow = new ShadowRoot(this, mode); return this.shadow; }
  getBoundingClientRect() { const { left = 0, top = 0, width = 0, height = 0 } = this.rect ?? {}; return { left, top, width, height, x: left, y: top, right: left + width, bottom: top + height }; }
  checkVisibility() { for (let n = this; n; n = outOf(n)) if (n.css?.display === "none") return false; return true; }
  getClientRects() { return this.rect ? [this.getBoundingClientRect()] : []; }
  matches(css) { return matches(this, css); }
  closest(css) { for (let n = this; n instanceof HTMLElement; n = n.parentNode) if (matches(n, css)) return n; return null; }
  click() { this.dispatchEvent(new Event_("click", { bubbles: true, composed: true })); }
  // The page keeps a CSP: an inline style in here would count as broken.
  set innerHTML(html) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const open = [this];
    for (const [, close, tag, attrs, text] of html.matchAll(/<(\/)?([a-z][\w-]*)((?:\s+[\w-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*\/?>|([^<]+)/gi)) {
      if (text !== undefined) { if (text.trim()) open.at(-1).childNodes.push(Object.assign(new Text(text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&")), { parentNode: open.at(-1) })); continue; }
      if (close) { if (open.length > 1) open.pop(); continue; }
      const el = create(tag.toLowerCase());
      for (const [, k, v1, v2] of attrs.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) { el.attrs.set(k, (v1 ?? v2 ?? "").replace(/&quot;/g, '"')); if (k === "style") broken(this); }
      el.parentNode = open.at(-1); open.at(-1).childNodes.push(el);
      if (!VOID.test(tag)) open.push(el);
    }
  }
}
let unplaced = 0; // inline styles in markup that is not in a page yet
const broken = (el) => { const p = el.page; if (p) p.broke("style attribute"); else unplaced++; };
export const inlineStyles = () => { const n = unplaced; unplaced = 0; return n; };
export class ShadowRoot extends Node_ { adoptedStyleSheets = []; constructor(host, mode) { super(); this.host = host; this.mode = mode; } }
export class HTMLInputElement extends HTMLElement {
  #value = null; #checked = null;
  get type() { return (this.getAttribute("type") ?? "text").toLowerCase(); } set type(v) { this.setAttribute("type", v); }
  get defaultValue() { return this.getAttribute("value") ?? ""; }
  get value() { return this.#value ?? this.defaultValue; } set value(v) { this.#value = String(v); }
  get defaultChecked() { return this.hasAttribute("checked"); }
  get checked() { return this.#checked ?? this.defaultChecked; } set checked(v) { this.#checked = Boolean(v); }
  get maxLength() { return Number(this.getAttribute("maxlength") ?? -1); }
  get size() { return Number(this.getAttribute("size") ?? 20); }
  get inputMode() { return this.getAttribute("inputmode") ?? ""; }
  get disabled() { return this.hasAttribute("disabled"); } get readOnly() { return this.hasAttribute("readonly"); }
  get labels() { return this.page ? this.getRootNode().querySelectorAll("label").filter((l) => l.contains(this) || (this.id && l.getAttribute("for") === this.id)) : []; }
}
export class HTMLTextAreaElement extends HTMLInputElement { get type() { return "textarea"; } get defaultValue() { return this.textContent; } }
export class HTMLSelectElement extends HTMLElement {
  #at = null;
  get type() { return "select-one"; }
  get options() { return this.querySelectorAll("option"); }
  get selectedIndex() { return this.#at ?? Math.max(0, this.options.findIndex((o) => o.defaultSelected)); } set selectedIndex(n) { this.#at = n; }
  get selectedOptions() { const o = this.options[this.selectedIndex]; return o ? [o] : []; }
  get value() { return this.selectedOptions[0]?.value ?? ""; } set value(v) { this.#at = this.options.findIndex((o) => o.value === v); }
  get disabled() { return this.hasAttribute("disabled"); } get multiple() { return this.hasAttribute("multiple"); }
  get labels() { return HTMLInputElement.prototype.__lookupGetter__("labels").call(this); }
}
export class HTMLOptionElement extends HTMLElement {
  get text() { return this.textContent.trim().replace(/\s+/g, " "); } get value() { return this.getAttribute("value") ?? this.text; }
  get defaultSelected() { return this.hasAttribute("selected"); } get disabled() { return this.hasAttribute("disabled"); }
  get selected() { return this.closest("select")?.selectedOptions[0] === this; } set selected(v) { const s = this.closest("select"); if (v) s.selectedIndex = s.options.indexOf(this); }
  get label() { return this.getAttribute("label") ?? this.text; } get index() { return this.closest("select").options.indexOf(this); }
}
export class HTMLFormElement extends HTMLElement {}
class HTMLIFrameElement extends HTMLElement {
  /** The page in the frame. One of another site shows its document to nobody. */
  get contentDocument() { return this.frame && !this.foreign ? this.frame.document : null; }
  get contentWindow() { return this.frame ? (this.foreign ? this.frame.outside : this.frame) : null; }
}
class HTMLCanvasElement extends HTMLElement { width = 1; height = 1; getContext() { return new Proxy({}, { get: () => () => {}, set: () => true }); } toDataURL() { return "data:image/png;base64,eA=="; } }
const KINDS = { input: HTMLInputElement, textarea: HTMLTextAreaElement, select: HTMLSelectElement, option: HTMLOptionElement, form: HTMLFormElement, iframe: HTMLIFrameElement, canvas: HTMLCanvasElement };
export const create = (tag) => new (KINDS[tag] ?? HTMLElement)(tag);

export class Document extends Node_ {
  sheets = []; get adoptedStyleSheets() { return this.sheets; } set adoptedStyleSheets(all) { this.sheets = all; }
  readyState = "complete"; activeElement = null;
  constructor(win) { super(); this.defaultView = win; }
  get nodeType() { return 9; }
  get documentElement() { return this.children[0] ?? null; }
  get body() { return this.querySelector("body"); } get head() { return this.querySelector("head"); }
  createElement(tag) { return create(tag.toLowerCase()); }
  getElementsByTagName(tag) { return this.querySelectorAll(tag); }
  hasFocus() { return true; }
  get title() { return this.name ?? "A page"; } set title(s) { this.name = s; }
  createRange() { let el; return { selectNodeContents(n) { el = n; }, getBoundingClientRect: () => el.getBoundingClientRect() }; }
  createTreeWalker(root) {
    return { currentNode: root, previousNode() {
      const n = this.currentNode; if (n === root || !n.parentNode) return null;
      const kids = n.parentNode.childNodes, at = kids.indexOf(n); let to = kids[at - 1];
      if (to) while (to.childNodes.at(-1)) to = to.childNodes.at(-1); else to = n.parentNode;
      return to === root ? null : (this.currentNode = to);
    } };
  }
}

/** A page with `url`; `parent` is the page it is a frame of. `run(script)` runs one as the browser would. */
export function makePage({ url = "http://127.0.0.1:3425/a/", parent = null, ...more } = {}) {
  const win = new EventTarget_(), observers = new Set();
  const post = (from) => (data) => { const ev = new Event_("message", { data, source: from }); win.hear(ev, true); win.hear(ev, false); };
  const doc = new Document(win);
  Object.assign(win, {
    window: win, document: doc, innerWidth: 1200, innerHeight: 800, location: new URL(url), problems: [],
    top: parent?.top ?? win, parent: parent ?? win, postMessage: post(win), outside: { postMessage: post(win) }, hearFrom: (from, data) => post(from)(data),
    broke: (what) => win.problems.push(what),
    added: (to, n) => { for (const o of observers) if (!o.names) o.fn([{ target: to, addedNodes: [n] }]); },
    renamed: (target, name, oldValue) => { for (const o of observers) if (o.names?.includes(name)) o.fn([{ target, oldValue }]); }, observing: () => observers.size,
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe(_, how) { this.names = how?.attributeFilter; observers.add(this); } disconnect() { observers.delete(this); } },
    CSSStyleSheet: class { replaceSync(t) { this.text = t; } }, CSS: { escape }, Event: Event_, InputEvent: Event_, MouseEvent: Event_, PointerEvent: Event_, AbortController, URL, console,
    getComputedStyle: (el) => ({ display: /^(span|b|i|a|label|strong|em)$/.test(el.localName) ? "inline" : "block", visibility: "visible", overflow: "visible", cursor: "auto", fontFamily: "", webkitTextFillColor: "rgb(0, 0, 0)", backgroundImage: "none", backgroundColor: "rgba(0, 0, 0, 0)", opacity: "1", content: "none", paddingRight: "0px", paddingLeft: "0px", paddingTop: "0px", ...el.css }),
    setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: (f) => { queueMicrotask(f); return 0; },
    Node: Node_, Element: HTMLElement, HTMLElement, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement, HTMLFormElement, Document, ShadowRoot, EventTarget: EventTarget_, NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    ...more,
  });
  doc.appendChild(create("html")).append(create("head"), create("body"));
  win.document.querySelector("body").rect = { left: 0, top: 0, width: 1200, height: 800 };
  const world = vm.createContext(win);
  win.run = (script) => vm.runInContext(script, world);
  win.globalOf = world;
  return win;
}
