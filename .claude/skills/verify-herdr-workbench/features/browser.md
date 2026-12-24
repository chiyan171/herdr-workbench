# Web viewer and browser annotator

A person opens a web page or local HTML in a docked native WKWebView pane, and can annotate it (draw/pick elements, add a note) and send the annotation to an Agent terminal.

## Sub-features

- `web-open` opens a URL or a local HTML file in the docked WKWebView (`web-viewer` mod).
- `web-nav` back/forward/reload/zoom/open-external via the toolbar or commands.
- `web-annotate` toggles the annotator overlay on the page.
- `annot-submit` sends the annotation (screenshot + notes) to a chosen Agent terminal via the annotator daemon (`hc send`/`hc put`).
- `annot-history` lists past annotations and resends one.

## How to get to it (user POV)

- Open the Browser panel, or from Files open a local `.html` (renders in the same native pane).
- Type a URL or local path in the pane's address bar, Enter.
- Toggle the annotator, draw/select, write a note, pick an Agent, submit.

## Driving it with verify.mjs

- **Open a URL.** `node $V do tab.new --name web --space <sp> --mod web-viewer --props '{"url":"http://127.0.0.1:8765/"}'`. Serve local pages with the group's `node $R/site.mjs 8765` (no outside sites). `<sp>` is `status`'s `space`.
- **Open a local file.** `--props '{"file":"'$D'/docs/page.html"}'`.
- **Bad host.** `--props '{"url":"http://no.such.host.invalid/"}'`, then `node $V see "加载失败"` — a load error shows in the GPUI chrome.
- **Navigation.** `node $V do web-viewer.back` / `.forward` / `.reload` / `.open-external` drive the command layer (not the toolbar buttons).
- **Annotator from the page.** The overlay mounts an OPEN shadow root (`#__herdr_annotator_host`), and a bridge is exposed to the page's own JS world (`window.__herdrAnnotatorBridge`, `window.webkit.messageHandlers.herdrAnnotator`). A test page can call `list_agents` / `list_history` / `submit_to_agent` itself and read the reply via `window.__herdrAnnotatorReply`. The annotator daemon must be live first — open the Browser panel once (`--mod browser-annotator`) so it writes `data/browser-annotator/daemon.json`.
- **Agent stub.** `node $V agent` seeds an agent terminal to receive a submit; read a terminal with `node $V hc read <terminal>`.

## Gotchas

- **Security (audit PREVIEW-9, S1):** the `herdrAnnotator` bridge is reachable from any page's own JS (and from iframes — injected with `forMainFrameOnly: false`). Once the annotator daemon is live, a page can `submit_to_agent` into any listed terminal, including plain shells, and the text is typed in and executed. Treat any page opened here as able to reach terminals.
- The window screenshot captures only the GPUI frame, **not** the native WKWebView pixels. Verify page content by the page's own callbacks (e.g. a local server's `/report`), not OCR.
- `file://` navigation triggered from an `http` page is blocked by WKWebView (good). Downloads (`application/octet-stream`) silently do nothing (no download delegate).
- `annotator-daemon.mjs` runs `pgrep -f .../annotator-daemon.mjs` and SIGTERMs every match owned by the user — it can kill other windows' (and a real user's) daemons. In a test window, put a `pgrep` shim in `$WBV_DIR/bin` that filters to your own dir before opening the Browser panel.
- The daemon needs both a stateFile and dataRoot; web-viewer boots it with only the dataRoot, so page-triggered auto-start currently fails (`exit 2`) until the Browser panel has started it once.
- Notes live only in page memory — reload/navigation loses them (**Not driven yet**).
