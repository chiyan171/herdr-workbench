// The kinds of documents and the limits of a sheet, for the document service and for the Files tabs.
export const MAX_ROWS = 50000, MAX_COLS = 200;
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffef\uac00-\ud7af]/;

export const displayWidth = (s) => { let w = 0; for (const ch of String(s ?? "")) w += CJK.test(ch) ? 2 : 1; return w; };
export const FAST_SHEETS = new Set(["xlsx", "xlsm"]), LEGACY_SHEETS = new Set(["xls", "xlsb", "ods"]);
export const DELIMITED = new Set(["csv", "tsv"]), FAST_DOCS = new Set(["docx", "docm", "pptx", "pptm"]);
export const LEGACY_OFFICE = new Set(["doc", "dot", "dotx", "rtf", "odt", "ppt", "pps", "ppsx", "odp", "hwp", "hwpx", "hml"]);
export const NATIVE_IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"]);
export const CONVERT_IMAGES = new Set(["ico", "icns", "heic", "heif", "avif", "tif", "tiff"]);
export const IMAGES = new Set([...NATIVE_IMAGES, ...CONVERT_IMAGES]);
export const MARKDOWN = new Set(["md", "markdown", "mdx"]);
