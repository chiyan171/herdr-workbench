# Web viewer and browser annotator

A person opens a web page or local HTML in a docked native WKWebView pane, and can annotate it (draw/pick elements, add a note) and send the annotation to an Agent terminal.

## Sub-features

- `web-open` opens a URL or a local HTML file in the docked WKWebView (`web-viewer` mod).
- `web-nav` back/forward/reload/zoom/open-external/reveal-finder via the toolbar or commands (when `stageSize.width < 480`, zoom, width, scheme, `🎯 标注`, and Finder reveal hide, and `↗ 外部` collapses to `↗`). Terminal links (`editor-links/link.js`) route URLs, `:line:col` paths, and SSH `localhost` tunnels. `tabs-names` exposes `cmd-shift-b`/`ctrl-cmd-b` and browser palette commands.
- `web-popup` a window a page opens (sign-in) is a real one over the tab: it keeps `window.opener`, says which site it is, and closes itself or with the tab. One for each click of the person.
- `web-download` files go to `~/Downloads` under a free name, with a notice. One for each click, then the page has to ask. When an agent clicked, each one asks.
- `web-dialogs` alert, confirm, prompt, file chooser and password sign-in, on a card over the page. Camera and microphone are refused. Where an agent was, a chooser opens only right after a press on something to press there; else a notice says to press again.
- `web-under-menus` the page is a window over Herdr's, so it leaves the screen for every menu, question and dialog. A menu waits up to 60 ms for that (`openOverlayAfterWebViewHide`), then opens in any case; the picture of the page comes behind it once it is taken. The host also asks `herdr-app.sock` 20 times a second. Only a small window of these mods (the CI failure window of git-panel) may stand beside a page that stays; it says where it is at the first move of the pointer in it. A `kind: "window"` of any other mod hides the page as long as it is open.
- `web-find` `cmd-f` opens a find bar over the page, `cmd-g` and `cmd-shift-g` walk through the matches.
- `web-size` the toolbar button 全宽 / 手机 / 平板 / 桌面 shows the page 390, 820 or 1280 wide, 浅色 / 深色 flips its colours. Both are for one page and in the editor's HTML preview too.
- `web-live` a local page loads again when it or a file it links is saved (macOS), at the same scroll place. Not over a form that the person or an agent filled in, nor over a note not sent yet: then a card offers 刷新, and an agent's answers say that the page is an old one. A hidden page waits until it is shown.
- `web-dev-servers` the end of a Space's right-click menu, or the command `Dev Servers of This Space`, lists the ports its terminals listen on, with the program. A click opens one: here in the built-in browser, on Windows and Linux in the system's. For a Space on an SSH machine see [ssh.md](ssh.md).
- `web-agent` lets an agent use the page on the screen with `page-cli.mjs`: `open`, `read`, `screenshot`, `click`, `type`, nothing else. macOS only. For a site other than `localhost` and loopback addresses a card with the whole host asks the person, before anything is loaded, again at every click, window or redirect that leads to one. A yes is for that site in that tab. 停止 holds after a restart and in every host (`data/web-viewer/agents-stopped`), until 重新允许, and what was under way does not go on after that either (`agents-stops` only grows).
- `web-agent-turn` a page is in one hand: `hand` in `GET /state`, with `turn`, which grows at each change. `TabSlot.pass(to:)` is the only place that changes it.
  - `person`: no bar. An agent's first command brings up the card `Agent 想操作这个标签页`, or `Agent 想看和操作这个网站` for another site. 允许 → `agent`. A tab that `open` had made begins in `agent`.
  - `agent`: the bar `Agent 正在操作这个网页。` with 停止. A press, a key, words without a key (dictation, emoji), a drop, back, forward, reload, an address, find, zoom, or a press in a window of the page → `paused`: that works as ever, waiting commands answer `The user works on this page now`, and a load under way ends. One that a form was sent with goes on, and its answer comes in without a question. Scrolling, moving the mouse, width and colours change nothing. 停止 → `person`, in every tab.
  - `paused`: the bar `你在操作，Agent 已暂停。…`. 交给 Agent → `agent`; 关闭 → `person`. It takes no press for 0.7 s after it came or moved.
  - 10 minutes without a command → `person`.
  - What a page wants after the agent had it, and what is not surely the person's own press, asks: `网页要打开另一页`, `网页要打开一个窗口`, `网页要发送内容`, `网页要下载一个文件`. That ends when the person has gone on to another page. When a form was sent and its answer is on another site or may not come, the card says `刚才提交的内容可能已经生效`.
- `web-agent-secrets` passwords, codes and secret parts of an address are never read or filled, and are grey in an agent's pictures and in the picture behind a dialog. These are two questions. `own.held`: may it be a code? Then it is hidden, wherever it is drawn: 4 to 10 digits or letters with words about a code near by. `own.secret`: is the field clearly for one, by its kind, its label or the nearest words before it? Only then it is not filled either. `身份证号码` and `Employee code` are neither. Not found: 4 or 5 digits inside a sentence (`Your PIN is 4711`). All else an agent can read and change while the page is its own.
- `web-agent-refs` a ref dies when the page changes hands or address, and when anything in its row, group or dialog changes: text, values, states, pictures. For a button outside a row the headings and all that is ticked or chosen count too. `read` prints states and the row: `e4 button "Delete" (disabled) in "Ana 1001"`. In a group it prints the name of the group: `radio "Free" in "Plan"`.
- `web-agent-type` in a list `type` takes the words of an option before its value, not one that is disabled, nor one of two alike. The answer is what is chosen in the end. An amount that the page changes (`12.50` to `1250`) is an error.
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
- **Dev servers.** Start one in the Space's terminal (`node $V hc send t1 'node -e "require(\"http\").createServer((q,r)=>r.end(\"hi\")).listen(5199)"'`), `node $V do spaces-sidebar.dev-servers`, wait 1 s, `node $V see "localhost:5199"`, `node $V key enter`. With `&` and the shell gone it is still listed. Or `node $V click <the Space's x,y> --right`, then `node $V click "Open localhost:5199"`.
- **Navigation.** `node $V do web-viewer.back` / `.forward` / `.reload` / `.open-external` drive the command layer (not the toolbar buttons).
- **Size and colours.** `node $V click "全宽"`, `node $V click "浅色"`, or `node $V do web-viewer.width` / `.scheme`. `GET /state` of the host says `width` and `dark`.
- **Load again.** Change the file with `sed -i ''`, wait 2 s, look at `title` in `GET /state?tabId=…`. For the card, type in a field of the page first.
- **Clicks in the page.** The page is a window of the host, not of Herdr: `cua-driver call click '{"session":"…","pid":<pid>,"window_id":<panelWinId>,"x":…,"y":…}'` with both numbers from `GET /health`. The same with `type_text`, `scroll` and `get_window_state` (a picture with the page in it). It works in the background; a click with cmd does not.
- **Find.** `node $V do web-viewer.find`; the key `cmd-f` needs the keyboard in the pane (`node $V do web-viewer.focus` first).
- **Popups, downloads, dialogs.** `node --test tests/webview-asks.property.test.mjs tests/webview-asks-2.property.test.mjs tests/webview-asks-3.property.test.mjs` does all of them in the real host, on a site of its own (`tests/page-agent.property.test.mjs` covers agent control). `tests/webview-probe.swift` presses the buttons a person would. For the live window, build the host together with the probe, put it in the test home as `data/web-viewer/herdr-webview` (newer than its source), and ask it at the port in `probe.port`. `{"do":"look"}` lists windows and cards; a window's `number` goes to `cua-driver call get_window_state` with `screenshot_out_file` for a picture.
- **As an agent.** In a terminal of the window: `node $V hc send t1 'node ~/.config/herdr-app/mods/web-viewer/page-cli.mjs open localhost:8792'`, then `read`, `type e1 "…"`, `click e6`. `http://[::ffff:7f00:1]:<port>/` is this computer under a name the host does not know, so the card about the site comes without a site outside. On `localhost` the card about the tab comes first: 允许 takes a press 0.7 s after it came. The cards are in the accessibility tree of the page's window, and their buttons take a press by `element_token`.
- **A menu over the page.** With a page shown, click the "+" of the tab bar: `overlays` in `status` names the menu, `visible` in `GET /health` is false, and `node $V shot` shows the picture of the page behind the menu. `escape` brings the page back. Kill the window with the menu open (`kill -9`), `node $V restart`: the page shows again.
- **Annotator.** `node $V do web-viewer.annotate` opens the panel. It sits in a closed shadow root and a script world of its own, so a test page cannot read it, click in it or reach the bridge. With an unlocked screen, pick and submit with real clicks. The first look at the Agent list starts the annotator daemon, in a new home too: wait for `data/browser-annotator/daemon.json`.
- **A page cannot send.** A page that tries `window.webkit.messageHandlers.herdrAnnotator`, `window.__herdrAnnotatorBridge`, a made-up Alt+A or a click it makes itself reaches no terminal. `tests/page-cannot-type.property.test.mjs` does this in WKWebView and in Chrome.
- **Send and send again without a click.** `POST /submit` with `{terminal, globalNote, annotations}` and `POST /resend` with `{id}` at the port and with the `x-annotator-token` of that `daemon.json` do what 提交 and 重发 do. Both texts must be the same in `node $V hc read <terminal>`. This does not prove the buttons.
- **The page as the person sees it.** `POST /snapshot` with `{tabId, outPath}` at the web view host (`data/web-viewer/daemon.json`, header `x-webview-token`) writes a PNG of the page with the annotator on it. The `activeTabId` of `GET /health` is the `tabId`.
- **Agent stub.** `node $V agent` seeds an agent terminal to receive a submit; read a terminal with `node $V hc read <terminal>`.

## Gotchas

- An annotation goes to a running Agent only. A shell, or a terminal whose Agent has quit, is refused with `没有发送`, so start the stub first.
- The window screenshot captures only the GPUI frame, **not** the native WKWebView pixels. Verify page content by the page's own callbacks (e.g. a local server's `/report`), not OCR.
- The host docks its pages to the Herdr with the same `HERDR_APP_HOME`, by the environment that Herdr was started with. Before version 3 it took the biggest window named Herdr, which is the person's. With an unlocked screen, look at `herdrWinId` in `GET /health` first.
- `file://` navigation triggered from an `http` page is blocked by WKWebView (good).
- Put a new host binary beside the old one and `mv` it over. macOS refuses a program that was written over in place (`Taskgated Invalid Signature` in `~/Library/Logs/DiagnosticReports`). The tab tries five starts, then says 已停止自动重试 until someone clicks 重试.
- Each `fetch` of a mod costs Herdr up to 0.4 s, most of it on a core: it reads every certificate of the keychain. So the tab of a page says `/sync` and `/state` through files (`host-files.js`, folder `data/web-viewer/files-<port>`) and asks over HTTP only when no answer comes. `netstat -an -p tcp | grep "127.0.0.1.<port> " | grep -c TIME_WAIT` counts the requests of the last 30 s: 0 with a page that just stands there, besides your own. The number after the `-` in `answer/<tab>` counts what the tabs asked by file: about 8 more in 10 s.
- A Herdr window that lies wholly behind others stops its timers, so its page costs nothing and does not follow either. Measure CPU or lag only with a part of the window in sight, and look whether that number still grows.
- WebKit keeps a page's data under the name of the host's program in the real `~/Library`, whatever `HOME` says. The harness and the tests set `CFFIXED_USER_HOME` to a folder of their own, or they would share cookies with the person. A host you start by hand needs it too. It forgets cookies at the end.
- JavaScript that the host runs counts as a click for WebKit, not for the rules above: use the probe's `{"do":"click"}` before a second window or file.
- An agent's command works only while the page is on the screen. A window that lies wholly behind another counts as hidden, so `page-cli.mjs` answers `not on the screen`: put the test window where a part of it shows (`bounds` in `$WBV_DIR/home/.config/herdr-app/window.json`, then `restart`).
- With the screen locked the mod hides the web view, so the probe sees no page until `POST /sync` with `visible: true`; the editor's HTML pane does not open one at all.
- With the screen locked the web view window is not on screen, so keys do not reach the page either.
- Notes live only in page memory, so going to another page loses them. A save on disk does not: the page is not loaded again while there is a note that is not sent.
