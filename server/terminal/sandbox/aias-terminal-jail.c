/*
 * aias-sandbox — the process jail the terminal runs inside.
 *
 * The Render container blocks mount() (AppArmor profile cri-containerd.apparmor.d),
 * so a namespace/bubblewrap jail is not available here. What the kernel does give
 * an unprivileged process is Landlock: a per-process, inherited, irreversible
 * filesystem allowlist enforced by an LSM. This helper applies that allowlist plus
 * a seccomp denylist for the syscalls that would reach around it (ptrace, cross
 * process memory, kernel modules) and a set of rlimits, then execs the shell.
 *
 * Everything not named on the command line is denied: other accounts' workspaces,
 * the app database, /proc/<pid>/environ and the rest of the container.
 *
 * Usage:
 *   aias-sandbox --rw DIR --ro DIR --rw-file FILE --ro-file FILE \
 *                --cwd DIR --fsize-mb N --data-mb N --nofile N \
 *                --debug -- <program> [args...]
 *   aias-sandbox --probe     print the Landlock ABI this kernel offers
 *
 * Exit 78 (EX_CONFIG) when the kernel has no Landlock: the caller falls back.
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/resource.h>
#include <sys/prctl.h>
#include <stddef.h>
#include <stdarg.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

/* ---- Landlock (defined here so the helper builds on older headers) ---- */
#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#endif
#ifndef __NR_landlock_add_rule
#define __NR_landlock_add_rule 445
#endif
#ifndef __NR_landlock_restrict_self
#define __NR_landlock_restrict_self 446
#endif
#define LL_CREATE_RULESET_VERSION (1U << 0)
#define LL_RULE_PATH_BENEATH 1

#define FS_EXECUTE      (1ULL << 0)
#define FS_WRITE_FILE   (1ULL << 1)
#define FS_READ_FILE    (1ULL << 2)
#define FS_READ_DIR     (1ULL << 3)
#define FS_REMOVE_DIR   (1ULL << 4)
#define FS_REMOVE_FILE  (1ULL << 5)
#define FS_MAKE_CHAR    (1ULL << 6)
#define FS_MAKE_DIR     (1ULL << 7)
#define FS_MAKE_REG     (1ULL << 8)
#define FS_MAKE_SOCK    (1ULL << 9)
#define FS_MAKE_FIFO    (1ULL << 10)
#define FS_MAKE_BLOCK   (1ULL << 11)
#define FS_MAKE_SYM     (1ULL << 12)
#define FS_REFER        (1ULL << 13)
#define FS_TRUNCATE     (1ULL << 14)
#define FS_IOCTL_DEV    (1ULL << 15)

struct ll_ruleset_attr { unsigned long long handled_access_fs; unsigned long long handled_access_net; unsigned long long scoped; };
struct ll_path_beneath { unsigned long long allowed_access; int parent_fd; } __attribute__((packed));

#define DIR_RO (FS_READ_DIR | FS_READ_FILE | FS_EXECUTE)
#define DIR_RW (FS_READ_DIR | FS_READ_FILE | FS_EXECUTE | FS_WRITE_FILE | FS_REMOVE_DIR | FS_REMOVE_FILE | \
                FS_MAKE_DIR | FS_MAKE_REG | FS_MAKE_SOCK | FS_MAKE_FIFO | FS_MAKE_SYM | FS_REFER | FS_TRUNCATE | FS_IOCTL_DEV)
#define FILE_RO (FS_READ_FILE | FS_EXECUTE)
#define FILE_RW (FS_READ_FILE | FS_WRITE_FILE | FS_TRUNCATE | FS_IOCTL_DEV)

static int debug_on = 0;
static void dbg(const char *fmt, ...) {
  if (!debug_on) return;
  va_list ap;
  va_start(ap, fmt);
  fprintf(stderr, "aias-sandbox: ");
  vfprintf(stderr, fmt, ap);
  fprintf(stderr, "\n");
  va_end(ap);
}

static int add_rule(int ruleset_fd, const char *path, unsigned long long access, int is_dir) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    dbg("skip %s (%s)", path, strerror(errno));
    return -1;
  }
  struct stat st;
  if (fstat(fd, &st) < 0) { close(fd); return -1; }
  /* Landlock rejects directory-only rights on a file and file-only rights on a
   * directory, so the mask follows the inode the path resolves to. */
  if (!S_ISDIR(st.st_mode)) access &= (FS_READ_FILE | FS_WRITE_FILE | FS_EXECUTE | FS_TRUNCATE | FS_IOCTL_DEV);
  struct ll_path_beneath pb;
  memset(&pb, 0, sizeof pb);
  pb.allowed_access = access;
  pb.parent_fd = fd;
  int rc = (int)syscall(__NR_landlock_add_rule, ruleset_fd, LL_RULE_PATH_BENEATH, &pb, 0);
  if (rc < 0) dbg("rule failed %s (%s)", path, strerror(errno));
  close(fd);
  (void)is_dir;
  return rc;
}

/* Syscalls that would reach around the filesystem allowlist. Denied with EPERM. */
static int install_seccomp(void) {
  struct sock_filter filter[] = {
    /* only x86_64 */
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (unsigned)offsetof(struct seccomp_data, arch)),
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, (unsigned)offsetof(struct seccomp_data, nr)),
#ifdef __NR_ptrace
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ptrace, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_process_vm_readv
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_readv, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_process_vm_writev
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_writev, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_bpf
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_bpf, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_perf_event_open
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_perf_event_open, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_kexec_load
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_kexec_load, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_kexec_file_load
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_kexec_file_load, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_init_module
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_init_module, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_finit_module
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_finit_module, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_delete_module
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_delete_module, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_swapon
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_swapon, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_swapoff
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_swapoff, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_reboot
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_reboot, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_acct
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_acct, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_settimeofday
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_settimeofday, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_clock_settime
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clock_settime, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_adjtimex
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_adjtimex, 0, 1),
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
#ifdef __NR_ptrace
    /* end */
#endif
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog;
  prog.len = (unsigned short)(sizeof(filter) / sizeof(filter[0]));
  prog.filter = filter;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return -1;
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) < 0) return -1;
  return 0;
}

static void set_limit(int resource, rlim_t value) {
  if (!value) return;
  struct rlimit rl;
  if (getrlimit(resource, &rl) < 0) return;
  if (rl.rlim_max != RLIM_INFINITY && value > rl.rlim_max) value = rl.rlim_max;
  rl.rlim_cur = value;
  if (rl.rlim_max == RLIM_INFINITY || rl.rlim_cur <= rl.rlim_max) setrlimit(resource, &rl);
}

int main(int argc, char **argv) {
  const char *rw[256]; int n_rw = 0;
  const char *ro[1024]; int n_ro = 0;
  const char *rwf[128]; int n_rwf = 0;
  const char *rof[256]; int n_rof = 0;
  const char *cwd = NULL;
  long nproc = 0, fsize_mb = 0, data_mb = 0, nofile = 0;
  int argi = 1;

  for (; argi < argc; argi++) {
    const char *a = argv[argi];
    if (!strcmp(a, "--")) { argi++; break; }
    else if (!strcmp(a, "--rw") && argi + 1 < argc) { if (n_rw < 256) rw[n_rw++] = argv[++argi]; }
    else if (!strcmp(a, "--ro") && argi + 1 < argc) { if (n_ro < 1024) ro[n_ro++] = argv[++argi]; }
    else if (!strcmp(a, "--rw-file") && argi + 1 < argc) { if (n_rwf < 128) rwf[n_rwf++] = argv[++argi]; }
    else if (!strcmp(a, "--ro-file") && argi + 1 < argc) { if (n_rof < 256) rof[n_rof++] = argv[++argi]; }
    else if (!strcmp(a, "--cwd") && argi + 1 < argc) cwd = argv[++argi];
    else if (!strcmp(a, "--nproc") && argi + 1 < argc) nproc = atol(argv[++argi]);
    else if (!strcmp(a, "--fsize-mb") && argi + 1 < argc) fsize_mb = atol(argv[++argi]);
    else if (!strcmp(a, "--data-mb") && argi + 1 < argc) data_mb = atol(argv[++argi]);
    else if (!strcmp(a, "--nofile") && argi + 1 < argc) nofile = atol(argv[++argi]);
    else if (!strcmp(a, "--debug")) debug_on = 1;
    else if (!strcmp(a, "--probe")) {
      long v = syscall(__NR_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
      if (v < 0) { printf("AIAS_SANDBOX_UNAVAILABLE errno=%d\n", errno); return 78; }
      printf("AIAS_SANDBOX_ABI=%ld\n", v);
      return 0;
    }
    else { fprintf(stderr, "aias-sandbox: unknown option %s\n", a); return 64; }
  }
  if (argi >= argc) { fprintf(stderr, "aias-sandbox: no command\n"); return 64; }

  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
  if (abi < 0) {
    fprintf(stderr, "AIAS_SANDBOX_UNAVAILABLE: landlock errno=%d (%s)\n", errno, strerror(errno));
    return 78;
  }
  dbg("landlock ABI %ld", abi);

  unsigned long long handled = (1ULL << 13) - 1;
  if (abi >= 2) handled |= FS_REFER;
  if (abi >= 3) handled |= FS_TRUNCATE;
  if (abi >= 5) handled |= FS_IOCTL_DEV;

  struct ll_ruleset_attr attr;
  memset(&attr, 0, sizeof attr);
  attr.handled_access_fs = handled;
  int rs = (int)syscall(__NR_landlock_create_ruleset, &attr, sizeof attr, 0);
  if (rs < 0) { fprintf(stderr, "AIAS_SANDBOX_UNAVAILABLE: ruleset errno=%d (%s)\n", errno, strerror(errno)); return 78; }

  for (int i = 0; i < n_rw; i++) add_rule(rs, rw[i], DIR_RW, 1);
  for (int i = 0; i < n_ro; i++) add_rule(rs, ro[i], DIR_RO, 1);
  for (int i = 0; i < n_rwf; i++) add_rule(rs, rwf[i], FILE_RW, 0);
  for (int i = 0; i < n_rof; i++) add_rule(rs, rof[i], FILE_RO, 0);

  /* rlimits: a fork bomb, a disk filler and a core dump are the three ways one
   * session takes the whole instance down for everybody. */
  set_limit(RLIMIT_CORE, 0);
  if (nproc > 0) set_limit(RLIMIT_NPROC, (rlim_t)nproc);
  if (nofile > 0) set_limit(RLIMIT_NOFILE, (rlim_t)nofile);
  if (fsize_mb > 0) set_limit(RLIMIT_FSIZE, (rlim_t)fsize_mb * 1024ULL * 1024ULL);
  if (data_mb > 0) set_limit(RLIMIT_DATA, (rlim_t)data_mb * 1024ULL * 1024ULL);

  if (install_seccomp() < 0) dbg("seccomp unavailable (%s)", strerror(errno));

  if (syscall(__NR_landlock_restrict_self, rs, 0) < 0) {
    fprintf(stderr, "AIAS_SANDBOX_UNAVAILABLE: restrict_self errno=%d (%s)\n", errno, strerror(errno));
    return 78;
  }
  close(rs);
  dbg("landlock applied, %d rw dirs, %d ro dirs, %d rw files, %d ro files", n_rw, n_ro, n_rwf, n_rof);

  if (cwd && chdir(cwd) < 0) dbg("chdir %s failed (%s)", cwd, strerror(errno));

  execvp(argv[argi], &argv[argi]);
  fprintf(stderr, "aias-sandbox: exec %s failed: %s\n", argv[argi], strerror(errno));
  return 127;
}
