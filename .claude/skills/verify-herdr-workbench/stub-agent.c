// Stands in for Claude Code in the test window. Compiled, not a script, because the mods identify an agent by its
// process name. It reports status the way agents do (OSC 7501), echoes what it is sent and works 6 s per message, or as long
// as `work 40` says. Its input box stays while it works, and what is sent then joins the turn, as in Claude Code.
// `limit 90` ends the turn as a usage limit does that resets in 90 s: it reports `error`, and writes that into its session file.
// ctrl+c stops the work, and quits when idle. It leaves the note Claude leaves about each running process,
// and names its session as it quits. Every event goes to $HOME/stub-agent.log.
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static volatile sig_atomic_t stop;
static void on_int(int s) { (void)s; stop = 1; }

static void note(const char *what, const char *text) {
  char path[1024], at[16];
  time_t now = time(NULL);
  snprintf(path, sizeof path, "%s/stub-agent.log", getenv("HOME"));
  strftime(at, sizeof at, "%T", localtime(&now));
  FILE *f = fopen(path, "a");
  if (f) { fprintf(f, "%s pid=%d %s %s\n", at, getpid(), what, text); fclose(f); }
}
// Claude keeps ~/.claude/sessions/<pid>.json while it runs, whichever window or terminal it is in.
static char record[1024], session[64];
static void forget(void) { unlink(record); }
static void remember(const char *id) {
  char dir[1000];
  strlcpy(session, id, sizeof session);
  snprintf(dir, sizeof dir, "%s/.claude", getenv("HOME")); mkdir(dir, 0700);
  strlcat(dir, "/sessions", sizeof dir); mkdir(dir, 0700);
  snprintf(record, sizeof record, "%s/%d.json", dir, getpid());
  FILE *f = fopen(record, "w");
  if (f) { fprintf(f, "{\"pid\":%d,\"sessionId\":\"%s\",\"kind\":\"interactive\"}", getpid(), id); fclose(f); atexit(forget); }
}
static void hit(int seconds) {
  char path[1024], id[64];
  if (!*session) { snprintf(id, sizeof id, "00000000-0000-4000-8000-%012d", getpid()); remember(id); }
  snprintf(path, sizeof path, "%s/.claude/projects", getenv("HOME")); mkdir(path, 0700);
  strlcat(path, "/-stub", sizeof path); mkdir(path, 0700);
  strlcat(path, "/", sizeof path); strlcat(path, session, sizeof path); strlcat(path, ".jsonl", sizeof path);
  FILE *f = fopen(path, "a");
  if (f) { fprintf(f, seconds ? "{\"type\":\"assistant\",\"error\":\"rate_limit\",\"quotaLimits\":{\"status\":\"rejected\",\"rateLimitType\":\"five_hour\",\"resetsAt\":%ld}}\n" : "{\"type\":\"assistant\"}\n", (long)time(NULL) + seconds); fclose(f); }
}
static void state(const char *s) { printf("\033]7501;state=%s:app=claude-code\033\\", s); fflush(stdout); }
static void box(void) { printf("\n────────────────────────────\n❯ "); fflush(stdout); }

int main(int argc, char **argv) {
  char line[4096], more[4096], args[1024] = "";
  for (int i = 1; i < argc; i++) { strlcat(args, argv[i], sizeof args); strlcat(args, " ", sizeof args); }
  struct sigaction sa = { .sa_handler = on_int }; // no SA_RESTART: ctrl+c must end the read
  sigaction(SIGINT, &sa, NULL);
  note("start", args);
  // `claude -p` answers once and leaves: the Git panel asks for a commit message this way.
  for (int i = 1; i < argc; i++) if (!strcmp(argv[i], "-p") || !strcmp(argv[i], "--print")) { usleep(1500000); puts("feat: message from the stub"); return 0; }
  for (int i = 1; i + 1 < argc; i++) if (!strcmp(argv[i], "--resume")) remember(argv[i + 1]);
  printf("\033]0;✳ Claude Code\007Stub agent\n");
  state("idle"); box();
  for (;;) {
    stop = 0;
    if (!fgets(line, sizeof line, stdin)) {
      note("exit", stop ? "ctrl+c" : "eof");
      if (*session) printf("\nResume this session with:\nclaude --resume %s\n", session);
      return 0;
    }
    line[strcspn(line, "\n")] = 0;
    if (!*line) { box(); continue; }
    note("got", line);
    state("working"); printf("⏺ working on: %s\n", line); box();
    struct pollfd in = { .fd = 0, .events = POLLIN };
    int seconds = 6, limit = 0;
    if (sscanf(line, "limit %d", &limit) == 1) { hit(limit); printf("\n⏺ You've hit your limit\n"); state("error"); box(); continue; }
    if (*session) hit(0);
    sscanf(line, "work %d", &seconds);
    for (int i = 0; i < seconds * 10 && !stop; i++) if (poll(&in, 1, 100) == 1 && fgets(more, sizeof more, stdin)) {
      more[strcspn(more, "\n")] = 0;
      note("joined", more); box();
    }
    if (stop) note("interrupted", line);
    printf(stop ? "\n⏺ interrupted\n" : "\n⏺ done\n"); state("idle"); box();
  }
}
