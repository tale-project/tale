/*
 * tale-harness-guard — the preload a harness CLI takes its keys through.
 *
 * Every exec of a session runs at runnerd's uid, and while a process is
 * dumpable any other process of that uid may read its /proc/<pid>/environ,
 * mem and fd/ entries. A harness (Claude Code, OpenCode, Pi) holds the turn's
 * keys: the session's gateway key, a person's subscription token, their own
 * provider keys. runnerd makes itself non-dumpable for its own token
 * (daemon/nondumpable/tale-nondumpable.c), but the kernel makes a process
 * dumpable again at every exec, and the harnesses are programs Tale does not
 * build. So the keys reach a harness on a descriptor instead of in its
 * environment, and this library, loaded with LD_PRELOAD, runs before the
 * program's own code:
 *
 *   TALE_HARNESS_KEYS_EXE  the names of the executables (/proc/self/exe)
 *                          that take the keys, comma-separated.
 *   TALE_HARNESS_KEYS_SCRIPT  optional: the script an interpreter named
 *                          above must run, as the end of the real path of
 *                          its first argument (Pi runs as `node <pi>`) past
 *                          the options SCRIPT_OPTIONS names (Hermes runs as
 *                          `python3 -I <tale-hermes-run>`): any other
 *                          program of that interpreter, run earlier or
 *                          beside it, leaves the keys alone.
 *   TALE_HARNESS_KEYS_VIA  the programs that carry the descriptor on to
 *                          the one that takes the keys, comma-separated: an
 *                          executable's name, or the name of the script an
 *                          interpreter runs (the real path of its first
 *                          argument past those options) — runnerd's shim,
 *                          Pi's tale-pi-run.
 *   TALE_HARNESS_KEYS_FD   the descriptor runnerd hands the keys over on (a
 *                          socket): NAME=VALUE entries, each ended by a NUL
 *                          byte, then the end of runnerd's writing.
 *   TALE_HARNESS_GUARD_ALLOW_PTRACE_SCOPE_0
 *                          "1" lets the keys in where Yama's ptrace_scope
 *                          is 0 or missing (see below); runnerd sets it only
 *                          from its own environment, never from an exec's.
 *
 * Every program that starts with the descriptor named is one of three:
 *
 *   - the one that takes the keys (TALE_HARNESS_KEYS_EXE, and _SCRIPT);
 *   - a carrier (TALE_HARNESS_KEYS_VIA), which keeps the descriptor for the
 *     program it runs next. The guard makes it non-dumpable at once, so it
 *     holds the descriptor dumpable only from its exec to this constructor;
 *   - any other. The guard closes the descriptor, drops its variables and
 *     itself from LD_PRELOAD and lets the program run: neither it nor its
 *     children can read the keys. runnerd, which sees the handover end
 *     without the taker's acknowledgement, fails the exec closed.
 *
 * In the program that takes the keys, it clears the dumpable flag (prctl
 * PR_SET_DUMPABLE 0), then makes sure nothing can read them as they arrive:
 *
 *   - no tracer is attached (TracerPid in /proc/self/status is 0). Once the
 *     flag is clear no process of the uid may attach, so one attached
 *     before (from the exec on) is the only one that could, and it is
 *     refused here;
 *   - Yama's /proc/sys/kernel/yama/ptrace_scope is 1 or more: under 0 (or
 *     without Yama) any process of the uid may attach to any other, and to
 *     this program in the instant between its exec and the flag. Refused
 *     unless the operator opted out (above). With the opt-out, the TracerPid
 *     check proves nothing: a process of the uid may attach in that
 *     instant, read the descriptor or change the program, and detach before
 *     the check runs. The opt-out accepts that.
 *
 * Then it reads the descriptor to its end (nothing on it — the keys taken by
 * another reader — is refused too), sets each key in the environment, sends
 * runnerd one acknowledgement byte back on it, closes it, and removes its
 * variables and itself from LD_PRELOAD, so the program's children start
 * without it. Its /proc entries then belong to root; its initial
 * environment, which is all that /proc/<pid>/environ shows, never held a key.
 *
 * Its children inherit the keys in their own environment, as they did
 * before: a command the harness runs for the agent reads them there. Running
 * those commands at a uid of their own is the follow-up that closes that.
 *
 * Anything wrong ends the program (exit 126) rather than run it with its
 * keys in reach or without them: a descriptor that is not one, a kernel
 * that refuses the flag, a tracer, a ptrace_scope of 0, a read that fails,
 * no keys, keys past MAX_KEYS_BYTES, a malformed entry.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

#define KEYS_FD_ENV "TALE_HARNESS_KEYS_FD"
#define KEYS_EXE_ENV "TALE_HARNESS_KEYS_EXE"
#define KEYS_SCRIPT_ENV "TALE_HARNESS_KEYS_SCRIPT"
#define KEYS_VIA_ENV "TALE_HARNESS_KEYS_VIA"
/* The byte the taker sends runnerd back once it holds the keys
 * (harness-keys.ts HARNESS_KEYS_ACK). */
#define KEYS_ACK 0x06
#define ALLOW_PTRACE_ENV "TALE_HARNESS_GUARD_ALLOW_PTRACE_SCOPE_0"
#define GUARD_NAME "tale-harness-guard.so"
#define MAX_KEYS_BYTES (256 * 1024)
/* The tests build the guard with another path, to judge a missing and a
 * zero scope without changing the host's. */
#ifndef PTRACE_SCOPE_PATH
#define PTRACE_SCOPE_PATH "/proc/sys/kernel/yama/ptrace_scope"
#endif

static void refuse(const char *why) {
  dprintf(STDERR_FILENO, "tale-harness-guard: %s\n", why);
  _exit(126);
}

/* Whether `name` is one of the comma-separated names in `list`. */
static int listed(const char *list, const char *name) {
  size_t length = strlen(name);
  for (const char *at = list; *at != '\0';) {
    const char *comma = strchr(at, ',');
    size_t span = comma == NULL ? strlen(at) : (size_t)(comma - at);
    if (span == length && strncmp(at, name, span) == 0) return 1;
    if (comma == NULL) break;
    at = comma + 1;
  }
  return 0;
}

/* Whether the real path of `path` ends with `/<suffix>`. */
static int resolves_to(const char *path, const char *suffix) {
  char real[PATH_MAX];
  if (realpath(path, real) == NULL) return 0;
  size_t length = strlen(real);
  size_t want = strlen(suffix);
  return want > 0 && length > want && real[length - want - 1] == '/' &&
         strcmp(real + length - want, suffix) == 0;
}

/* The last part of a path. */
static const char *base_name(const char *path) {
  const char *slash = strrchr(path, '/');
  return slash == NULL ? path : slash + 1;
}

/* This program's executable, as /proc/self/exe names it; 0 when unread. */
static int own_exe(char *exe, size_t size) {
  ssize_t length = readlink("/proc/self/exe", exe, size - 1);
  if (length <= 0) return 0;
  exe[length] = '\0';
  return 1;
}

/* The options an interpreter may get before its script, spelled exactly so.
 * None takes a value and none runs other code. No other option is skipped: one
 * that takes a value (`-c`, `-m`, `-X`) would make that value the "script". */
static const char *const SCRIPT_OPTIONS[] = {
    /* Python's isolated mode, which a wrapper's shebang passes
     * (`#!/usr/local/bin/python3 -I` hands the interpreter `-I <script>`). */
    "-I",
    /* node: a signal from its uid opens no inspector in it. */
    "--disable-sigusr1",
    /* node: Qwen Code's WebAssembly parser stays on V8's baseline compiler,
     * which bounds its memory (the image's launcher passes both). */
    "--no-wasm-tier-up",
    "--no-wasm-dynamic-tiering",
};

static int is_script_option(const char *argument) {
  for (size_t i = 0; i < sizeof SCRIPT_OPTIONS / sizeof *SCRIPT_OPTIONS; i++)
    if (strcmp(argument, SCRIPT_OPTIONS[i]) == 0) return 1;
  return 0;
}

/* The script an interpreter runs: its first argument past SCRIPT_OPTIONS.
 * NULL when there is none. */
static const char *script_argument(int argc, char **argv) {
  if (argv == NULL) return NULL;
  for (int i = 1; i < argc && argv[i] != NULL; i++)
    if (!is_script_option(argv[i])) return argv[i];
  return NULL;
}

/* Whether this program is the one that takes the keys: its executable is
 * named, and, where a script is named, it runs that script. */
static int takes_keys(const char *exe, int argc, char **argv) {
  const char *exes = getenv(KEYS_EXE_ENV);
  if (exes == NULL || *exes == '\0') return 0;
  if (!listed(exes, base_name(exe))) return 0;
  const char *script = getenv(KEYS_SCRIPT_ENV);
  if (script == NULL || *script == '\0') return 1;
  const char *runs = script_argument(argc, argv);
  return runs != NULL && resolves_to(runs, script);
}

/* Whether this program carries the descriptor on to the one that takes the
 * keys: its executable is named among the carriers, or, for an interpreter,
 * the script it runs (by the name of its real path). */
static int carries_keys(const char *exe, int argc, char **argv) {
  const char *via = getenv(KEYS_VIA_ENV);
  if (via == NULL || *via == '\0') return 0;
  if (listed(via, base_name(exe))) return 1;
  const char *runs = script_argument(argc, argv);
  char real[PATH_MAX];
  return runs != NULL && realpath(runs, real) != NULL &&
         listed(via, base_name(real));
}

/* The first line of a small file, without its newline; 0 when unreadable. */
static int read_line(const char *path, char *line, size_t size) {
  FILE *file = fopen(path, "re");
  if (file == NULL) return 0;
  int got = fgets(line, (int)size, file) != NULL;
  fclose(file);
  if (got) line[strcspn(line, "\n")] = '\0';
  return got;
}

/* Refuse when a tracer is attached to this program. */
static void refuse_traced(void) {
  FILE *status = fopen("/proc/self/status", "re");
  if (status == NULL) refuse("/proc/self/status is unreadable");
  char line[256];
  long tracer = -1;
  while (fgets(line, sizeof line, status) != NULL) {
    if (strncmp(line, "TracerPid:", 10) == 0) {
      tracer = strtol(line + 10, NULL, 10);
      break;
    }
  }
  fclose(status);
  if (tracer != 0) refuse("a tracer is attached to the harness");
}

/* Refuse where any process of the uid may attach to any other: Yama's
 * ptrace_scope missing or 0, unless the operator opted out. */
static void refuse_open_ptrace(void) {
  const char *allow = getenv(ALLOW_PTRACE_ENV);
  if (allow != NULL && strcmp(allow, "1") == 0) return;
  char scope[16];
  if (!read_line(PTRACE_SCOPE_PATH, scope, sizeof scope))
    refuse("kernel.yama.ptrace_scope is missing: any process of the uid may "
           "attach to the harness (" ALLOW_PTRACE_ENV "=1 on runnerd opts "
           "out)");
  if (strcmp(scope, "0") == 0)
    refuse("kernel.yama.ptrace_scope is 0: any process of the uid may "
           "attach to the harness (" ALLOW_PTRACE_ENV "=1 on runnerd opts "
           "out)");
}

/* LD_PRELOAD without this library, or unset when nothing else is left. */
static void drop_self_from_preload(void) {
  const char *preload = getenv("LD_PRELOAD");
  if (preload == NULL) return;
  /* What is kept is never longer than LD_PRELOAD itself: each kept entry
   * and its one separator come from it. */
  size_t size = strlen(preload) + 1;
  char *kept = malloc(size);
  if (kept == NULL) refuse("out of memory");
  size_t used = 0;
  char *copy = strdup(preload);
  if (copy == NULL) refuse("out of memory");
  char *saved = NULL;
  for (char *entry = strtok_r(copy, ": ", &saved); entry != NULL;
       entry = strtok_r(NULL, ": ", &saved)) {
    const char *slash = strrchr(entry, '/');
    if (strcmp(slash == NULL ? entry : slash + 1, GUARD_NAME) == 0) continue;
    size_t length = strlen(entry);
    if (used + (used > 0) + length >= size) refuse("LD_PRELOAD is malformed");
    if (used > 0) kept[used++] = ':';
    memcpy(kept + used, entry, length);
    used += length;
  }
  kept[used] = '\0';
  if (used == 0)
    unsetenv("LD_PRELOAD");
  else
    setenv("LD_PRELOAD", kept, 1);
  free(copy);
  free(kept);
}

/* The guard's variables, and the guard itself, out of the environment the
 * program's children start with. */
static void leave_no_trace(void) {
  unsetenv(KEYS_FD_ENV);
  unsetenv(KEYS_EXE_ENV);
  unsetenv(KEYS_SCRIPT_ENV);
  unsetenv(KEYS_VIA_ENV);
  unsetenv(ALLOW_PTRACE_ENV);
  drop_self_from_preload();
}

/* Clear the dumpable flag, and make sure the kernel did. */
static void make_nondumpable(void) {
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0)
    refuse("the kernel refused to make the harness non-dumpable");
  if (prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) != 0)
    refuse("the harness is still dumpable after it cleared the flag");
}

/* glibc hands a constructor the program's argc, argv and envp. */
__attribute__((constructor)) static void take_keys(int argc, char **argv,
                                                   char **envp) {
  (void)envp;
  const char *named = getenv(KEYS_FD_ENV);
  if (named == NULL) return;

  char *end = NULL;
  errno = 0;
  long fd = strtol(named, &end, 10);
  if (errno != 0 || end == named || *end != '\0' || fd < 3 || fd > INT_MAX)
    refuse(KEYS_FD_ENV " names no descriptor");

  char exe[PATH_MAX];
  int known = own_exe(exe, sizeof exe);
  if (!known || !takes_keys(exe, argc, argv)) {
    if (known && carries_keys(exe, argc, argv)) {
      /* It runs the program that takes them next: it keeps the
       * descriptor, out of reach of the uid's other processes. */
      make_nondumpable();
      return;
    }
    /* Not a program of the handover: neither it nor its children read the
     * keys. runnerd sees the handover end unacknowledged. */
    close((int)fd);
    leave_no_trace();
    return;
  }

  make_nondumpable();
  refuse_traced();
  refuse_open_ptrace();

  char *keys = malloc(MAX_KEYS_BYTES);
  if (keys == NULL) refuse("out of memory");
  size_t length = 0;
  for (;;) {
    ssize_t got = read((int)fd, keys + length, MAX_KEYS_BYTES - length);
    if (got < 0) {
      if (errno == EINTR) continue;
      refuse("reading the keys failed");
    }
    if (got == 0) break;
    length += (size_t)got;
    if (length == MAX_KEYS_BYTES) refuse("the keys are too large");
  }
  if (length == 0) refuse("no keys arrived on the descriptor");

  for (size_t at = 0; at < length;) {
    char *entry = keys + at;
    size_t span = strnlen(entry, length - at);
    if (span == length - at) refuse("a key entry is not terminated");
    char *equals = strchr(entry, '=');
    if (equals == NULL || equals == entry) refuse("a key entry is malformed");
    *equals = '\0';
    if (setenv(entry, equals + 1, 1) != 0) refuse("setting a key failed");
    at += span + 1;
  }
  explicit_bzero(keys, length);
  free(keys);

  /* runnerd waits for this byte, and fails the exec closed without it. A
   * descriptor that is no socket (a test's pipe) takes none, and a runnerd
   * that is gone needs none: neither is an error here. */
  const char ack = KEYS_ACK;
  if (send((int)fd, &ack, 1, MSG_NOSIGNAL) != 1 && errno != ENOTSOCK &&
      errno != EPIPE && errno != ECONNRESET)
    refuse("acknowledging the keys failed");
  close((int)fd);

  leave_no_trace();
}
