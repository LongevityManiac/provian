/*
 * provian-procs: the observer's one long-lived process-table reader on macOS.
 *
 * The observer starts it once and asks it questions on stdin, one line each; it answers each
 * with one JSON line on stdout. It never starts another program, opens no window and holds no
 * network connection. It reads only what `ps` and `lsof` would show the same user.
 *
 *   P <id> <gen> [<pid> ...] the process table: pid, ppid, pgid, uid, start time, `ps` comm, executable
 *                            path, argv. Sent whole ("full") unless the caller holds generation
 *                            <gen>, then only what changed and the pids that went away. The listed
 *                            pids also get resident memory (KiB) and CPU time (ms).
 *   O <id> <client> <server> the pid owning the loopback TCP connection client port -> server port
 *
 * "comm" and "argv" are the bytes as they are (a path compares with a path). When any of them has a
 * byte `ps` escapes (tab, newline, control, non-ASCII), the row also carries "vcomm" / "vargv": the
 * same words as `LC_ALL=C ps` prints them (strvis), for what must read exactly as it did under `ps`.
 *
 * It exits when stdin closes (the observer went away).
 */
#include <errno.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc_info.h>
#include <sys/sysctl.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>
#include <vis.h>

static char *argbuf;
static int argmax;
#define MAX_WORDS 4096
static char *words[MAX_WORDS];
static size_t lens[MAX_WORDS];

/* argv from KERN_PROCARGS2: [argc][exec path\0][\0 padding][argv0\0 argv1\0 ...][env...].
 * Returns the number of words, or -1 when the arguments cannot be read (another user's process). */
static int read_argv(pid_t pid, char **words, int max, size_t *lens) {
  int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
  size_t size = (size_t)argmax;
  if (sysctl(mib, 3, argbuf, &size, NULL, 0) != 0 || size < sizeof(int)) return -1;
  int argc;
  memcpy(&argc, argbuf, sizeof argc);
  char *p = argbuf + sizeof argc, *end = argbuf + size;
  while (p < end && *p) p++;            /* exec path */
  while (p < end && !*p) p++;           /* padding */
  int n = 0;
  for (int i = 0; i < argc && p < end && n < max; i++) {
    char *w = p;
    while (p < end && *p) p++;
    words[n] = w; lens[n] = (size_t)(p - w); n++;
    p++;
  }
  return n;
}

/* A growable byte buffer: one process's JSON object, kept between reads. */
typedef struct { char *p; size_t n, cap; } buf_t;
static void bput(buf_t *b, const void *d, size_t n) {
  if (b->n + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap : 256;
    while (b->n + n + 1 > cap) cap *= 2;
    char *q = realloc(b->p, cap);
    if (!q) return;
    b->p = q; b->cap = cap;
  }
  memcpy(b->p + b->n, d, n); b->n += n; b->p[b->n] = 0;
}
static void bstr(buf_t *b, const char *s, size_t n) {
  bput(b, "\"", 1);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') { char e[2] = { '\\', (char)c }; bput(b, e, 2); }
    else if (c < 0x20) { char e[8]; int k = snprintf(e, sizeof e, "\\u%04x", c); bput(b, e, (size_t)k); }
    else bput(b, &s[i], 1);
  }
  bput(b, "\"", 1);
}
/* Does `ps` print this word differently (strvis(VIS_TAB | VIS_NL | VIS_NOSLASH) escapes a byte)? */
static int needs_vis(const char *s, size_t n) {
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c < 0x20 || c >= 0x7f) return 1;
  }
  return 0;
}
/* A word as `ps` prints it. */
static void bvstr(buf_t *b, const char *s, size_t n) {
  if (!needs_vis(s, n)) { bstr(b, s, n); return; }
  size_t cap = 4 * n + 1;
  char *d = malloc(cap);
  if (!d) { bstr(b, "", 0); return; }
  /* strvisx (macOS 10.0+, unlike strnvisx) writes at most 4n+1 bytes: exactly `cap`. */
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  int k = strvisx(d, s, n, VIS_TAB | VIS_NL | VIS_NOSLASH);
#pragma clang diagnostic pop
  bstr(b, d, k < 0 ? 0 : (size_t)k);
  free(d);
}
static void bfmt(buf_t *b, const char *fmt, long long a, long long c, long long g, unsigned long long d, long long e) {
  char t[192]; int k = snprintf(t, sizeof t, fmt, a, c, g, d, e); if (k > 0) bput(b, t, (size_t)k);
}

/* One process as last read. `json` is its object without the closing brace. */
typedef struct { pid_t pid; long start; int zombie; char comm[MAXCOMLEN + 1]; time_t argv_at; buf_t json; int seen; } ent_t;
static ent_t *ents; static size_t nents, capents;
static unsigned long long gen;

/* Arguments are read again for a process younger than this, and for every process this often:
 * a program may retitle itself (process.title) after it starts. A process whose name changed has
 * exec'd another program and is read again at once. (Both can be set on the command line, for tests.) */
static long young_secs = 60, refresh_secs = 60;

static ent_t *find(pid_t pid) {
  size_t lo = 0, hi = nents;
  while (lo < hi) { size_t m = (lo + hi) / 2; if (ents[m].pid < pid) lo = m + 1; else hi = m; }
  return lo < nents && ents[lo].pid == pid ? &ents[lo] : NULL;
}
static int by_pid(const void *a, const void *b) {
  pid_t x = ((const struct kinfo_proc *)a)->kp_proc.p_pid, y = ((const struct kinfo_proc *)b)->kp_proc.p_pid;
  return (x > y) - (x < y);
}

static void build(buf_t *b, struct kinfo_proc *k) {
  pid_t pid = k->kp_proc.p_pid;
  char path[PROC_PIDPATHINFO_MAXSIZE];
  int plen = proc_pidpath(pid, path, sizeof path);
  size_t clen = strnlen(k->kp_proc.p_comm, sizeof k->kp_proc.p_comm);
  /* A zombie has exited: `ps` shows it as <defunct>, and so does this. */
  static char defunct[] = "<defunct>";
  int zombie = k->kp_proc.p_stat == SZOMB;
  int nw = zombie ? 1 : read_argv(pid, words, MAX_WORDS, lens);
  if (zombie) { words[0] = defunct; lens[0] = sizeof defunct - 1; }
  b->n = 0;
  bfmt(b, "{\"pid\":%lld,\"ppid\":%lld,\"pgid\":%lld,\"uid\":%llu,\"start\":%lld,", pid, k->kp_eproc.e_ppid,
       (long long)k->kp_eproc.e_pgid, k->kp_eproc.e_ucred.cr_uid, (long long)k->kp_proc.p_starttime.tv_sec);
  /* "comm" as `ps -o comm` shows it: the command's first word, else the executable. */
  const char *cs; size_t cn;
  if (nw > 0) { cs = words[0]; cn = lens[0]; }
  else if (plen > 0) { cs = path; cn = (size_t)plen; }
  else { cs = k->kp_proc.p_comm; cn = clen; }
  bput(b, "\"comm\":", 7);
  bstr(b, cs, cn);
  if (needs_vis(cs, cn)) { bput(b, ",\"vcomm\":", 9); bvstr(b, cs, cn); }
  bput(b, ",\"path\":", 8);
  if (plen > 0) bstr(b, path, (size_t)plen); else bput(b, "null", 4);
  /* What ps shows for arguments it cannot read: the process's name in parentheses. */
  char shown[64];
  if (nw < 0) {
    int n = snprintf(shown, sizeof shown, "(%.*s)", (int)clen, k->kp_proc.p_comm);
    words[0] = shown; lens[0] = (size_t)(n < 0 ? 0 : n); nw = 1;
  }
  int vis = 0;
  bput(b, ",\"argv\":[", 9);
  for (int w = 0; w < nw; w++) { if (w) bput(b, ",", 1); bstr(b, words[w], lens[w]); vis |= needs_vis(words[w], lens[w]); }
  bput(b, "]", 1);
  if (vis) {
    bput(b, ",\"vargv\":[", 10);
    for (int w = 0; w < nw; w++) { if (w) bput(b, ",", 1); bvstr(b, words[w], lens[w]); }
    bput(b, "]", 1);
  }
}

static void emit(FILE *o, ent_t *e, int stat, int *first) {
  if (!*first) fputc(',', o);
  *first = 0;
  fwrite(e->json.p, 1, e->json.n, o);
  if (stat) {
    struct proc_taskinfo ti;
    if (proc_pidinfo(e->pid, PROC_PIDTASKINFO, 0, &ti, sizeof ti) == (int)sizeof ti) {
      mach_timebase_info_data_t tb;
      mach_timebase_info(&tb);
      unsigned long long ns = (ti.pti_total_user + ti.pti_total_system) * tb.numer / tb.denom;
      fprintf(o, ",\"rssKb\":%llu,\"cpuMs\":%llu", ti.pti_resident_size / 1024, ns / 1000000ULL);
    }
  }
  fputc('}', o);
}

/* `P <id> <gen> [pid ...]`: the table. When the caller holds the table as of `gen` (the generation
 * this helper last answered), only what changed since then and the pids that went away; otherwise
 * all of it ("full"). Listed pids also get memory and CPU time, every time. */
static void list(FILE *o, const char *id, unsigned long long have, pid_t *stat, int nstat) {
  int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0 };
  size_t size = 0;
  struct kinfo_proc *procs = NULL;
  for (int tries = 0; tries < 4; tries++) {
    if (sysctl(mib, 4, NULL, &size, NULL, 0) != 0) break;
    size += size / 4 + 16 * sizeof(struct kinfo_proc);
    free(procs);
    procs = malloc(size);
    if (!procs) break;
    if (sysctl(mib, 4, procs, &size, NULL, 0) == 0) goto ok;
    if (errno != ENOMEM) break;
  }
  free(procs);
  fprintf(o, "{\"id\":%s,\"error\":\"unreadable\"}\n", id);
  return;
ok:;
  size_t count = size / sizeof(struct kinfo_proc);
  qsort(procs, count, sizeof *procs, by_pid);
  int full = have == 0 || have != gen;
  time_t now = time(NULL);
  ent_t *next = calloc(count ? count : 1, sizeof(ent_t));
  unsigned char *changed = calloc(count ? count : 1, 1);
  if (!next || !changed) { free(next); free(changed); free(procs); fprintf(o, "{\"id\":%s,\"error\":\"unreadable\"}\n", id); return; }
  size_t nn = 0;
  for (size_t i = 0; i < nents; i++) ents[i].seen = 0;
  for (size_t i = 0; i < count; i++) {
    struct kinfo_proc *k = &procs[i];
    pid_t pid = k->kp_proc.p_pid;
    if (pid <= 0 || (nn && next[nn - 1].pid == pid)) continue;
    long start = (long)k->kp_proc.p_starttime.tv_sec;
    int zombie = k->kp_proc.p_stat == SZOMB;
    ent_t *old = find(pid);
    ent_t *e = &next[nn];
    char comm[MAXCOMLEN + 1] = {0};
    memcpy(comm, k->kp_proc.p_comm, strnlen(k->kp_proc.p_comm, MAXCOMLEN));
    int reread = !old || old->start != start || old->zombie != zombie || strcmp(old->comm, comm) != 0
      || now - start < young_secs || now - old->argv_at >= refresh_secs;
    if (old) { old->seen = 1; e->json = old->json; old->json = (buf_t){0}; e->argv_at = old->argv_at; }
    if (reread) {
      buf_t fresh = {0};
      build(&fresh, k);
      changed[nn] = !old || fresh.n != e->json.n || memcmp(fresh.p, e->json.p, fresh.n) != 0;
      free(e->json.p);
      e->json = fresh;
      e->argv_at = now;
    }
    e->pid = pid; e->start = start; e->zombie = zombie; memcpy(e->comm, comm, sizeof comm);
    nn++;
  }
  gen++;
  fprintf(o, "{\"id\":%s,\"gen\":%llu,%s\"procs\":[", id, gen, full ? "\"full\":true," : "");
  int first = 1;
  for (size_t i = 0; i < nn; i++) {
    int st = 0;
    for (int s = 0; s < nstat; s++) if (stat[s] == next[i].pid) { st = 1; break; }
    if (full || changed[i] || st) emit(o, &next[i], st, &first);
  }
  fputs("],\"gone\":[", o);
  first = 1;
  for (size_t i = 0; i < nents; i++) {
    if (!ents[i].seen && !full) { fprintf(o, first ? "%d" : ",%d", ents[i].pid); first = 0; }
    free(ents[i].json.p);
  }
  fputs("]}\n", o);
  free(ents);
  ents = next; nents = nn; capents = count;
  free(changed);
  free(procs);
}

static int is_loopback(const struct in_sockinfo *in) {
  if (in->insi_vflag & INI_IPV4) return ntohl(in->insi_faddr.ina_46.i46a_addr4.s_addr) >> 24 == 127;
  const struct in6_addr *a = &in->insi_faddr.ina_6;
  return IN6_IS_ADDR_LOOPBACK(a) || (IN6_IS_ADDR_V4MAPPED(a) && a->s6_addr[12] == 127);
}

static pid_t owner(int client, int server) {
  int n = proc_listallpids(NULL, 0);
  if (n <= 0) return -1;
  pid_t *pids = calloc((size_t)n + 64, sizeof(pid_t));
  if (!pids) return -1;
  n = proc_listallpids(pids, (int)(((size_t)n + 64) * sizeof(pid_t)));
  pid_t self = getpid(), found = -1;
  for (int i = 0; i < n && found < 0; i++) {
    pid_t pid = pids[i];
    if (pid <= 0 || pid == self) continue;
    int bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (bytes <= 0) continue;
    struct proc_fdinfo *fds = malloc((size_t)bytes);
    if (!fds) continue;
    bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, bytes);
    int nfd = bytes > 0 ? bytes / (int)sizeof(struct proc_fdinfo) : 0;
    for (int f = 0; f < nfd; f++) {
      if (fds[f].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
      struct socket_fdinfo si;
      if (proc_pidfdinfo(pid, fds[f].proc_fd, PROC_PIDFDSOCKETINFO, &si, sizeof si) != (int)sizeof si) continue;
      if (si.psi.soi_kind != SOCKINFO_TCP) continue;
      const struct in_sockinfo *in = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
      if (ntohs((uint16_t)in->insi_lport) == client && ntohs((uint16_t)in->insi_fport) == server && is_loopback(in)) { found = pid; break; }
    }
    free(fds);
  }
  free(pids);
  return found;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_DFL);
  if (argc >= 3) { young_secs = atol(argv[1]); refresh_secs = atol(argv[2]); if (refresh_secs <= 0) refresh_secs = 60; }
  int mib[2] = { CTL_KERN, KERN_ARGMAX };
  size_t size = sizeof argmax;
  if (sysctl(mib, 2, &argmax, &size, NULL, 0) != 0 || argmax <= 0) argmax = 1 << 20;
  argbuf = malloc((size_t)argmax);
  if (!argbuf) return 1;
  char line[4096];
  while (fgets(line, sizeof line, stdin)) {
    char *tok = strtok(line, " \t\r\n");
    if (!tok) continue;
    char *id = strtok(NULL, " \t\r\n");
    if (!id || strspn(id, "0123456789") != strlen(id) || strlen(id) > 15) continue;
    if (strcmp(tok, "P") == 0) {
      char *g = strtok(NULL, " \t\r\n");
      unsigned long long have = g ? strtoull(g, NULL, 10) : 0;
      pid_t stat[32];
      int nstat = 0;
      for (char *t; nstat < 32 && (t = strtok(NULL, " \t\r\n")); ) stat[nstat++] = (pid_t)atoi(t);
      list(stdout, id, have, stat, nstat);
    } else if (strcmp(tok, "O") == 0) {
      char *c = strtok(NULL, " \t\r\n"), *s = strtok(NULL, " \t\r\n");
      int client = c ? atoi(c) : 0, server = s ? atoi(s) : 0;
      pid_t pid = client > 0 && client < 65536 && server > 0 && server < 65536 ? owner(client, server) : -1;
      if (pid > 0) printf("{\"id\":%s,\"pid\":%d}\n", id, pid);
      else printf("{\"id\":%s,\"pid\":null}\n", id);
    }
    fflush(stdout);
  }
  return 0;
}
