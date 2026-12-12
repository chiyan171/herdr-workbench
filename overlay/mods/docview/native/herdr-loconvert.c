/*
 * Persistent LibreOfficeKit in-memory conversion worker for Herdr DocView.
 * Eliminates the ~2.2-3.5s per-file `soffice --headless` cold-boot tax by
 * initializing LibreOfficeKit once via dlopen(libmergedlo.dylib) and serving
 * NDJSON conversion requests over stdin/stdout.
 *
 * Usage: herdr-loconvert <frameworksDir> [userProfileUrl]
 * Build (macOS): clang -O2 -Wall herdr-loconvert.c -o herdr-loconvert -ldl
 */
#include <ctype.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef struct _LibreOfficeKit LibreOfficeKit;
typedef struct _LibreOfficeKitClass LibreOfficeKitClass;
typedef struct _LibreOfficeKitDocument LibreOfficeKitDocument;
typedef struct _LibreOfficeKitDocumentClass LibreOfficeKitDocumentClass;

/* Append-only stable LibreOfficeKit ABI prefixes */
struct _LibreOfficeKitDocumentClass {
  size_t nSize;
  void (*destroy)(LibreOfficeKitDocument *pThis);
  int (*saveAs)(LibreOfficeKitDocument *pThis, const char *pUrl, const char *pFormat, const char *pFilterOptions);
};

struct _LibreOfficeKitDocument {
  LibreOfficeKitDocumentClass *pClass;
};

struct _LibreOfficeKitClass {
  size_t nSize;
  void (*destroy)(LibreOfficeKit *pThis);
  LibreOfficeKitDocument *(*documentLoad)(LibreOfficeKit *pThis, const char *pURL);
  char *(*getError)(LibreOfficeKit *pThis);
};

struct _LibreOfficeKit {
  LibreOfficeKitClass *pClass;
};

typedef LibreOfficeKit *(*LokHook2Fn)(const char *install_path, const char *user_profile_url);
typedef LibreOfficeKit *(*LokHook1Fn)(const char *install_path);

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static void json_write_escaped(FILE *out, const char *s) {
  fputc('"', out);
  if (s) {
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
      unsigned char c = *p;
      if (c == '"') fputs("\\\"", out);
      else if (c == '\\') fputs("\\\\", out);
      else if (c == '\b') fputs("\\b", out);
      else if (c == '\f') fputs("\\f", out);
      else if (c == '\n') fputs("\\n", out);
      else if (c == '\r') fputs("\\r", out);
      else if (c == '\t') fputs("\\t", out);
      else if (c < 0x20) fprintf(out, "\\u%04x", (unsigned int)c);
      else fputc(c, out);
    }
  }
  fputc('"', out);
}

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static int parse_hex4(const char *s, uint32_t *out) {
  int h0 = hex_val(s[0]), h1 = hex_val(s[1]), h2 = hex_val(s[2]), h3 = hex_val(s[3]);
  if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return 0;
  *out = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
  return 1;
}

static size_t append_utf8(char *dst, size_t pos, size_t cap, uint32_t cp) {
  if (cp <= 0x7F) {
    if (pos + 1 < cap) dst[pos++] = (char)cp;
  } else if (cp <= 0x7FF) {
    if (pos + 2 < cap) {
      dst[pos++] = (char)(0xC0 | (cp >> 6));
      dst[pos++] = (char)(0x80 | (cp & 0x3F));
    }
  } else if (cp <= 0xFFFF) {
    if (pos + 3 < cap) {
      dst[pos++] = (char)(0xE0 | (cp >> 12));
      dst[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
      dst[pos++] = (char)(0x80 | (cp & 0x3F));
    }
  } else if (cp <= 0x10FFFF) {
    if (pos + 4 < cap) {
      dst[pos++] = (char)(0xF0 | (cp >> 18));
      dst[pos++] = (char)(0x80 | ((cp >> 12) & 0x3F));
      dst[pos++] = (char)(0x80 | ((cp >> 6) & 0x3F));
      dst[pos++] = (char)(0x80 | (cp & 0x3F));
    }
  }
  return pos;
}

/* Locate a top-level JSON key (simple flat object parser for NDJSON RPC). */
static const char *json_find_value(const char *json, const char *key) {
  size_t klen = strlen(key);
  const char *p = json;
  int depth = 0;
  while (*p) {
    if (*p == '"') {
      const char *start = p + 1;
      p++;
      while (*p && *p != '"') {
        if (*p == '\\' && p[1]) p += 2;
        else p++;
      }
      if (!*p) return NULL;
      size_t slen = (size_t)(p - start);
      p++; /* skip closing quote */
      if (depth == 1 && slen == klen && memcmp(start, key, klen) == 0) {
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p == ':') {
          p++;
          while (*p && isspace((unsigned char)*p)) p++;
          return p;
        }
      }
      continue;
    }
    if (*p == '{' || *p == '[') depth++;
    else if (*p == '}' || *p == ']') depth--;
    p++;
  }
  return NULL;
}

static int json_get_int(const char *json, const char *key, long *out) {
  const char *v = json_find_value(json, key);
  if (!v || (*v != '-' && !isdigit((unsigned char)*v))) return 0;
  char *end = NULL;
  long val = strtol(v, &end, 10);
  if (end == v) return 0;
  *out = val;
  return 1;
}

static int json_get_string(const char *json, const char *key, char *dst, size_t cap) {
  const char *v = json_find_value(json, key);
  if (!v || *v != '"') return 0;
  v++;
  size_t pos = 0;
  while (*v && *v != '"') {
    if (*v == '\\') {
      v++;
      if (!*v) break;
      switch (*v) {
        case '"': if (pos + 1 < cap) dst[pos++] = '"'; v++; break;
        case '\\': if (pos + 1 < cap) dst[pos++] = '\\'; v++; break;
        case '/': if (pos + 1 < cap) dst[pos++] = '/'; v++; break;
        case 'b': if (pos + 1 < cap) dst[pos++] = '\b'; v++; break;
        case 'f': if (pos + 1 < cap) dst[pos++] = '\f'; v++; break;
        case 'n': if (pos + 1 < cap) dst[pos++] = '\n'; v++; break;
        case 'r': if (pos + 1 < cap) dst[pos++] = '\r'; v++; break;
        case 't': if (pos + 1 < cap) dst[pos++] = '\t'; v++; break;
        case 'u': {
          uint32_t cp = 0;
          if (v[1] && v[2] && v[3] && v[4] && parse_hex4(v + 1, &cp)) {
            v += 5;
            if (cp >= 0xD800 && cp <= 0xDBFF && v[0] == '\\' && v[1] == 'u') {
              uint32_t low = 0;
              if (v[2] && v[3] && v[4] && v[5] && parse_hex4(v + 2, &low) && low >= 0xDC00 && low <= 0xDFFF) {
                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                v += 6;
              }
            }
            pos = append_utf8(dst, pos, cap, cp);
          } else {
            v++;
          }
          break;
        }
        default: if (pos + 1 < cap) dst[pos++] = *v; v++; break;
      }
    } else {
      if (pos + 1 < cap) dst[pos++] = *v;
      v++;
    }
  }
  dst[pos] = '\0';
  return 1;
}

static void path_to_file_url(const char *path, char *out, size_t cap) {
  if (strncmp(path, "file://", 7) == 0) {
    snprintf(out, cap, "%s", path);
    return;
  }
  static const char hex[] = "0123456789ABCDEF";
  size_t pos = 0;
  const char *prefix = "file://";
  while (*prefix && pos + 1 < cap) out[pos++] = *prefix++;
  for (const unsigned char *p = (const unsigned char *)path; *p && pos + 4 < cap; p++) {
    unsigned char c = *p;
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
        c == '/' || c == '-' || c == '_' || c == '.' || c == '~' || c == ':') {
      out[pos++] = (char)c;
    } else {
      out[pos++] = '%';
      out[pos++] = hex[c >> 4];
      out[pos++] = hex[c & 0x0F];
    }
  }
  out[pos] = '\0';
}

int main(int argc, char **argv) {
  if (argc < 2 || !argv[1] || !argv[1][0]) {
    fprintf(stderr, "Usage: herdr-loconvert <frameworksDir> [userProfileUrl]\n");
    return 2;
  }

  /* Keep a dedicated stdout fd for clean NDJSON RPC; redirect fd 1 to /dev/null
     so LibreOffice internal logging can never corrupt the IPC stream. */
  int rpc_fd = dup(STDOUT_FILENO);
  if (rpc_fd < 0) return 2;
  int devnull = open("/dev/null", O_WRONLY);
  if (devnull >= 0) {
    dup2(devnull, STDOUT_FILENO);
    close(devnull);
  }
  FILE *rpc_out = fdopen(rpc_fd, "w");
  if (!rpc_out) return 2;

  const char *frameworks_dir = argv[1];
  const char *profile_url = (argc >= 3 && argv[2] && argv[2][0]) ? argv[2] : NULL;
  char lib_path[4096];
#ifdef __APPLE__
  snprintf(lib_path, sizeof(lib_path), "%s/libmergedlo.dylib", frameworks_dir);
#else
  snprintf(lib_path, sizeof(lib_path), "%s/libsofficeapp.so", frameworks_dir);
#endif

  double t0 = now_ms();
  void *dl = dlopen(lib_path, RTLD_LAZY | RTLD_GLOBAL);
  if (!dl) {
    const char *dlerr = dlerror();
    fprintf(rpc_out, "{\"ready\":false,\"error\":");
    json_write_escaped(rpc_out, dlerr ? dlerr : "dlopen failed");
    fprintf(rpc_out, "}\n");
    fflush(rpc_out);
    return 3;
  }

  LokHook2Fn hook2 = (LokHook2Fn)dlsym(dl, "libreofficekit_hook_2");
  LokHook1Fn hook1 = (LokHook1Fn)dlsym(dl, "libreofficekit_hook");
  LibreOfficeKit *lo = NULL;
  if (hook2) lo = hook2(frameworks_dir, profile_url);
  else if (hook1) lo = hook1(frameworks_dir);

  if (!lo || !lo->pClass || !lo->pClass->documentLoad) {
    fprintf(rpc_out, "{\"ready\":false,\"error\":\"libreofficekit_hook returned NULL\"}\n");
    fflush(rpc_out);
    return 4;
  }

  double init_ms = now_ms() - t0;
  fprintf(rpc_out, "{\"ready\":true,\"pid\":%d,\"initMs\":%.1f}\n", (int)getpid(), init_ms);
  fflush(rpc_out);

  char line[65536];
  char op[64];
  char input[8192];
  char out_path[8192];
  char out_url[24576];
  char format[64];
  char filter_opts[4096];

  while (fgets(line, sizeof(line), stdin) != NULL) {
    long id = 0;
    json_get_int(line, "id", &id);
    op[0] = '\0';
    if (!json_get_string(line, "op", op, sizeof(op))) continue;

    if (strcmp(op, "ping") == 0) {
      fprintf(rpc_out, "{\"id\":%ld,\"ok\":true,\"pid\":%d}\n", id, (int)getpid());
      fflush(rpc_out);
      continue;
    }

    if (strcmp(op, "quit") == 0) {
      fprintf(rpc_out, "{\"id\":%ld,\"ok\":true}\n", id);
      fflush(rpc_out);
      break;
    }

    if (strcmp(op, "convert") == 0) {
      input[0] = out_path[0] = format[0] = filter_opts[0] = '\0';
      if (!json_get_string(line, "input", input, sizeof(input)) ||
          !json_get_string(line, "out", out_path, sizeof(out_path)) ||
          !json_get_string(line, "format", format, sizeof(format))) {
        fprintf(rpc_out, "{\"id\":%ld,\"ok\":false,\"error\":\"Missing input, out, or format\"}\n", id);
        fflush(rpc_out);
        continue;
      }
      int has_opts = json_get_string(line, "filterOptions", filter_opts, sizeof(filter_opts)) && filter_opts[0] != '\0';
      path_to_file_url(out_path, out_url, sizeof(out_url));

      double cs = now_ms();
      LibreOfficeKitDocument *doc = lo->pClass->documentLoad(lo, input);
      if (!doc || !doc->pClass || !doc->pClass->saveAs) {
        char *err = lo->pClass->getError ? lo->pClass->getError(lo) : NULL;
        fprintf(rpc_out, "{\"id\":%ld,\"ok\":false,\"ms\":%.1f,\"error\":", id, now_ms() - cs);
        json_write_escaped(rpc_out, (err && err[0]) ? err : "documentLoad failed");
        fprintf(rpc_out, "}\n");
        fflush(rpc_out);
        if (err) free(err);
        continue;
      }

      int ok = doc->pClass->saveAs(doc, out_url, format, has_opts ? filter_opts : NULL);
      char *err = (!ok && lo->pClass->getError) ? lo->pClass->getError(lo) : NULL;
      if (doc->pClass->destroy) doc->pClass->destroy(doc);
      double elapsed = now_ms() - cs;

      if (ok) {
        fprintf(rpc_out, "{\"id\":%ld,\"ok\":true,\"ms\":%.1f}\n", id, elapsed);
      } else {
        fprintf(rpc_out, "{\"id\":%ld,\"ok\":false,\"ms\":%.1f,\"error\":", id, elapsed);
        json_write_escaped(rpc_out, (err && err[0]) ? err : "saveAs failed");
        fprintf(rpc_out, "}\n");
      }
      fflush(rpc_out);
      if (err) free(err);
      continue;
    }

    fprintf(rpc_out, "{\"id\":%ld,\"ok\":false,\"error\":\"Unknown op\"}\n", id);
    fflush(rpc_out);
  }

  if (lo->pClass->destroy) lo->pClass->destroy(lo);
  fclose(rpc_out);
  return 0;
}
