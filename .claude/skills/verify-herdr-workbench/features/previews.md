# Preview documents, Markdown, CSV, images and HTML

A person opens a non-text file in a Files tab and reads it rendered: PDF/Office pages, a Markdown page, a CSV grid, an image, or a local HTML page.

## Sub-features

- `preview-doc` renders PDF, DOCX, XLSX, PPTX and friends through the docview daemon (`overlay/mods/docview/main.js` is now a service-only stub; native `herdr-docrender`, with LibreOffice/poppler and pure-JS OOXML/RTF Markdown fallbacks).
- `preview-md` renders Markdown (tables, standalone images, mermaid with retry/lightbox, width presets `舒适`/`宽幅`/`铺满`).
- `preview-csv` shows `.csv` as a paged grid with inline cell editing (`.tsv` currently opens as plain text in `file-editor`; `preview-core.js` matches `/\.csv$/i` only, though `docview-daemon.mjs` handles `tsv` if routed there).
- `preview-image` shows PNG/JPG/GIF/WebP/HEIC/TIFF/ICO/SVG/BMP/AVIF.
- `preview-html` renders a local `.html` file in the embedded native WKWebView (shared with web-viewer; mini-toolbar has `←`/`→`/`↻`, zoom, `全宽/手机/平板/桌面`, `浅色/深色`, `🎯 标注`, `Live Tab`).
- `preview-ask` sends the page, slide or cell shown, with a line of the person's own, to a running agent (`Ask agent`).
- `preview-toggle` switches Markdown between preview and source with `cmd-shift-v`. Local HTML on macOS (`native-html`) skips `d.state`, so `cmd-shift-v` does nothing there; use the toolbar button `</> 源码` / `🌐 预览` (`fe-html-src-*`).

## How to get to it (user POV)

- Press `cmd-o`, type part of the name, Enter. A non-text file opens rendered, not as text.
- A Markdown file opens as a preview; `cmd-shift-v` shows the source. A local HTML file on macOS uses the `</> 源码` / `🌐 预览` toolbar button instead.

## Driving it with verify.mjs

Build fixtures with the group's helpers (they call no missing binaries): `node $R/mkfix.mjs $D` and `node $R/mkfix2.mjs $D`, where `$R=~/.cache/wb-verify/audit-2026-12-23/repro/preview` and `$D` is the window's `home/demo/docs`.

- **PDF.** `node $V key cmd-o`, `node $V type p500.pdf`, `node $V key enter`, `node $V see "1/500"`. Thumbnails and page 1 show. `p3.pdf`, a 50 MB PDF and names with Chinese/space/`#`/`?`/`%`/quote/`$()` all render (driven via the docview HTTP sweep, `node $R/sweep.mjs $D`).
- **XLSX grid.** Open `values.xlsx`, `node $V see "A"`. Merged and hidden sheet tabs are listed. (A hidden sheet shows as a normal tab with no marker — **Not driven yet** whether that is intended.)
- **CSV.** Open `rows100k.csv`, `node $V see "of 100001"` — it pages (`Rows 1-50 of …`). `wide.csv` (1000 cols) and `quoted.csv` (BOM + embedded newline/quote) render as grids; `tab.tsv` opens as plain text in `file-editor`.
- **Image.** Open `pic.svg` / `pic.png` / `pic.heic` / `pic.ico` etc., `node $V see "SVG OK"` (SVG) or check the image pane fills. `jpg-named.png` (wrong extension) renders.
- **Markdown.** Open `tbl2000.md` (2000-row table), `node $V see "T2000"` — big tables render (first paint ~2 s on a quiet machine). A standalone-line image `![x](pic.png)` renders.
- **Local HTML.** Open `page.html`; it renders in the embedded WKWebView. Note the window screenshot captures only the GPUI frame, not the native WKWebView layer, so verify by the page's own effects, not OCR of pixels.
- **Preview/source toggle.** In a Markdown tab, `node $V do file-editor.refresh-preview` calls `refreshMarkdown(d, cx, "reload")` (clears cached image/Mermaid entries and reloads them); `cmd-shift-v` toggles Markdown source. In a DocView tab, `file-editor.refresh-preview` resets `checkAt` and calls `checkDocView` (checks status/change on disk); use the `↻` toolbar button (`fresh: true`) to force re-render. In a local HTML tab on macOS, click `</> 源码` / `🌐 预览` (`↻` in the mini-toolbar reloads the WebView).

- **Ask agent, only a shell.** With a PDF shown and no agent, `node $V do file-editor.ask-agent`. `node $V text` shows the notice `没有正在运行的 Agent`, no window opens, and `node $V hc read t1` is unchanged.
- **Ask agent.** `node $V agent`, show the PDF again, `node $V do file-editor.ask-agent`, `node $V type "what is this"`, `node $V key enter`. `node $V hc read t2` ends with the file, the page picture and the question. The clipboard is as it was. `escape` with something typed asks first (`还没有发送`).

## Gotchas

- When LibreOffice is absent, `docx/docm/pptx/pptm/ppsx/rtf` fall back to pure-JS OOXML/RTF Markdown preview instead of failing with `"LibreOffice not installed"`. When poppler/ImageMagick are absent, other formats can still surface misleading `"… not installed"` errors for corrupt or unsupported files (audit PREVIEW-6).
- A document in front is looked at every second (over SSH or Windows, five times as long as one look takes, at most 5 s) and shows its change in place, but only while the window is `visible`: with the screen locked it is not, so nothing changes until the tab is opened again.
- XLSX >50000-row/>200-col truncation is not said (PREVIEW-3), and an empty shared string shifts the ones after it (PREVIEW-2). Cells follow their Excel number format (`docview/numfmt.mjs`, minus before currency); unknown *number* formats return `general(value)`, while unknown *date* formats render as `yyyy-mm-dd` or `yyyy-mm-dd hh:mm` (`BUILT_IN[14]`/`[22]`). DocView toolbar controls include `适应页面`, `适应宽度`, `100%`, `−`/`%`/`+`, `↻`, and `Text`/`Exact Pages`/`Pages`/`Table`.
- Give `see` a short slice of a line; the OCR reads `;`/`()` as full-width and mangles accented letters.
- The screen may be locked; preview opening works by `cmd-o`, but any button needs an unlocked screen.
