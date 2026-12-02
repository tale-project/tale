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
 *                          that take the keys, comma-separated. Any other
 *                          program the variables pass through (a wrapper, an
 *                          interpreter's `env` shebang) leaves them alone.
 *   TALE_HARNESS_KEYS_FD   the descriptor runnerd wrote the keys to:
 *                          NAME=VALUE entries, each ended by a NUL byte.
 *
 * In a program that takes the keys, it clears the dumpable flag (prctl
 * PR_SET_DUMPABLE 0), reads the descriptor to its end and closes it, sets
 * each key in the environment, and removes the two variables and itself
 * from LD_PRELOAD, so the program's children start without it. Its /proc
 * entries then belong to root; its initial environment, which is all that
 * /proc/<pid>/environ shows, never held a key.
 *
 * Its children inherit the keys in their own environment, as they did
 * before: a command the harness runs for the agent reads them there. Running
 * those commands at a uid of their own is the follow-up that closes that.
 *
 * Anything wrong ends the program (exit 126) rather than run it with its
 * keys in reach or without them: a descriptor that is not one, a kernel
 * that refuses the flag, a read that fails, a malformed entry.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#define KEYS_FD_ENV "TALE_HARNESS_KEYS_FD"
#define KEYS_EXE_ENV "TALE_HARNESS_KEYS_EXE"
#define GUARD_NAME "tale-harness-guard.so"
#define MAX_KEYS_BYTES (256 * 1024)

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

/* Whether this program is the one that takes the keys. */
static int takes_keys(void) {
  const char *exes = getenv(KEYS_EXE_ENV);
  if (exes == NULL || *exes == '\0') return 0;
  char exe[PATH_MAX];
  ssize_t length = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (length <= 0) return 0;
  exe[length] = '\0';
  const char *slash = strrchr(exe, '/');
  return listed(exes, slash == NULL ? exe : slash + 1);
}

/* LD_PRELOAD without this library, or unset when nothing else is left. */
static void drop_self_from_preload(void) {
  const char *preload = getenv("LD_PRELOAD");
  if (preload == NULL) return;
  char *kept = malloc(strlen(preload) + 1);
  if (kept == NULL) refuse("out of memory");
  kept[0] = '\0';
  char *copy = strdup(preload);
  if (copy == NULL) refuse("out of memory");
  char *saved = NULL;
  for (char *entry = strtok_r(copy, ": ", &saved); entry != NULL;
       entry = strtok_r(NULL, ": ", &saved)) {
    const char *slash = strrchr(entry, '/');
    if (strcmp(slash == NULL ? entry : slash + 1, GUARD_NAME) == 0) continue;
    if (kept[0] != '\0') strcat(kept, ":");
    strcat(kept, entry);
  }
  if (kept[0] == '\0')
    unsetenv("LD_PRELOAD");
  else
    setenv("LD_PRELOAD", kept, 1);
  free(copy);
  free(kept);
}

__attribute__((constructor)) static void take_keys(void) {
  const char *named = getenv(KEYS_FD_ENV);
  if (named == NULL || !takes_keys()) return;

  char *end = NULL;
  errno = 0;
  long fd = strtol(named, &end, 10);
  if (errno != 0 || end == named || *end != '\0' || fd < 3 || fd > INT_MAX)
    refuse(KEYS_FD_ENV " names no descriptor");

  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0)
    refuse("the kernel refused to make the harness non-dumpable");
  if (prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) != 0)
    refuse("the harness is still dumpable after it cleared the flag");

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
  close((int)fd);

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

  unsetenv(KEYS_FD_ENV);
  unsetenv(KEYS_EXE_ENV);
  drop_self_from_preload();
}
