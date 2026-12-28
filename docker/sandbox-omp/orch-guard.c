/*
 * orch-guard <cmd> [args...]: runs a command with the syscalls blocked that Kubernetes' RuntimeDefault profile forbids.
 * It sets no_new_privs, installs a seccomp filter on itself and execs the command; every descendant inherits the
 * filter and none can remove it. Neither step needs a privilege.
 *
 * Why, when the runtime's filter refuses most of these calls anyway: its refusals are logged on the node. When several
 * filters return actions of equal precedence, the kernel takes the most recently installed filter's, and that filter's
 * log flag decides about auditing. So our SECCOMP_RET_ERRNO, installed without SECCOMP_FILTER_FLAG_LOG, wins silently.
 * The call also never reaches the LSM hooks (AppArmor logs denied ptrace) or the sys_enter tracepoint.
 *
 * Built with -DORCH_GUARD_DUMP it runs nothing and prints the install flags and the filters of both architectures, one
 * "code jt jf k" line per instruction, for packages/runner/test/orch-guard.test.ts.
 */
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

/* No SECCOMP_FILTER_FLAG_LOG: with it, every refusal would be logged on the node. */
#define INSTALL_FLAGS 0u
#define NONE (-1) /* the architecture has no such syscall */

enum { X86_64, AARCH64 };

static const struct {
  unsigned audit_arch;
  int clone, personality, socket;
  int compat_exit_group; /* of the 32-bit ABI; its exit is 1 on both */
} arches[] = {
    [X86_64] = {AUDIT_ARCH_X86_64, 56, 135, 41, 252},
    [AARCH64] = {AUDIT_ARCH_AARCH64, 220, 92, 198, 248},
};

/*
 * What the containerd/Docker default profile refuses to a container without capabilities, plus the calls it allows on
 * kernels >= 4.8 (ptrace, process_vm_*). Left out:
 * - numbers without an implementation in current kernels (_sysctl, create_module, nfsservctl, vserver, ...);
 * - lsm_* and mseal, which are harmless and which only profiles older than them refuse.
 * adjtimex and clock_adjtime stay allowed, as in that profile: reading the clock state is harmless, setting it needs a
 * capability.
 * unshare is refused whole: the default profile refuses it with any flag, so letting harmless flags through here
 * would only bring the log entry back.
 */
static const struct {
  int nr[2]; /* X86_64, AARCH64 */
  int error;
} denied[] = {
    /* other processes */
    {{101, 117}, EPERM}, /* ptrace */
    {{310, 270}, EPERM}, /* process_vm_readv */
    {{311, 271}, EPERM}, /* process_vm_writev */
    {{440, 440}, EPERM}, /* process_madvise */
    {{438, 438}, EPERM}, /* pidfd_getfd */
    {{312, 272}, EPERM}, /* kcmp */
    /* namespaces; ENOSYS for clone3, whose flags are behind a pointer: libc and Go fall back to clone */
    {{272, 97}, EPERM},   /* unshare */
    {{308, 268}, EPERM},  /* setns */
    {{435, 435}, ENOSYS}, /* clone3 */
    /* mounts and roots */
    {{165, 40}, EPERM},  /* mount */
    {{166, 39}, EPERM},  /* umount2 */
    {{155, 41}, EPERM},  /* pivot_root */
    {{161, 51}, EPERM},  /* chroot */
    {{428, 428}, EPERM}, /* open_tree */
    {{429, 429}, EPERM}, /* move_mount */
    {{430, 430}, EPERM}, /* fsopen */
    {{431, 431}, EPERM}, /* fsconfig */
    {{432, 432}, EPERM}, /* fsmount */
    {{433, 433}, EPERM}, /* fspick */
    {{442, 442}, EPERM}, /* mount_setattr */
    {{467, 467}, EPERM}, /* open_tree_attr */
    {{457, 457}, ENOSYS}, /* statmount; new, so callers fall back to /proc/self/mountinfo */
    {{458, 458}, ENOSYS}, /* listmount */
    {{136, NONE}, EPERM}, /* ustat */
    {{139, NONE}, EPERM}, /* sysfs */
    {{304, 265}, EPERM}, /* open_by_handle_at */
    {{179, 60}, EPERM},  /* quotactl */
    {{443, 443}, EPERM}, /* quotactl_fd */
    {{167, 224}, EPERM}, /* swapon */
    {{168, 225}, EPERM}, /* swapoff */
    /* kernel interfaces; ENOSYS for io_uring, which programs then take as "not in this kernel" and use epoll */
    {{321, 280}, EPERM},  /* bpf */
    {{298, 241}, EPERM},  /* perf_event_open */
    {{323, 282}, EPERM},  /* userfaultfd */
    {{300, 262}, EPERM},  /* fanotify_init */
    {{212, 18}, EPERM},   /* lookup_dcookie */
    {{134, NONE}, EPERM}, /* uselib */
    {{248, 217}, EPERM},  /* add_key */
    {{249, 218}, EPERM},  /* request_key */
    {{250, 219}, EPERM},  /* keyctl */
    {{425, 425}, ENOSYS}, /* io_uring_setup */
    {{426, 426}, ENOSYS}, /* io_uring_enter */
    {{427, 427}, ENOSYS}, /* io_uring_register */
    /* NUMA policy */
    {{239, 236}, EPERM}, /* get_mempolicy */
    {{238, 237}, EPERM}, /* set_mempolicy */
    {{237, 235}, EPERM}, /* mbind */
    {{450, 450}, EPERM}, /* set_mempolicy_home_node */
    {{256, 238}, EPERM}, /* migrate_pages */
    {{279, 239}, EPERM}, /* move_pages */
    /* administration */
    {{246, 104}, EPERM},  /* kexec_load */
    {{320, 294}, EPERM},  /* kexec_file_load */
    {{175, 105}, EPERM},  /* init_module */
    {{313, 273}, EPERM},  /* finit_module */
    {{176, 106}, EPERM},  /* delete_module */
    {{169, 142}, EPERM},  /* reboot */
    {{163, 89}, EPERM},   /* acct */
    {{164, 170}, EPERM},  /* settimeofday */
    {{227, 112}, EPERM},  /* clock_settime */
    {{170, 161}, EPERM},  /* sethostname */
    {{171, 162}, EPERM},  /* setdomainname */
    {{103, 116}, EPERM},  /* syslog */
    {{153, 58}, EPERM},   /* vhangup */
    {{172, NONE}, EPERM}, /* iopl */
    {{173, NONE}, EPERM}, /* ioperm */
};
#define COUNT(a) (sizeof(a) / sizeof *(a))

/* CLONE_NEWNS | NEWCGROUP | NEWUTS | NEWIPC | NEWUSER | NEWPID | NEWNET, the mask of the default profile. clone cannot
 * create a time namespace: CLONE_NEWTIME lies in its exit-signal bits. */
#define CLONE_NEW_MASK 0x7e020000u
#define X32_BIT 0x40000000u
/* The personalities the default profile allows (Linux and PER_LINUX32, each with UNAME26, and the query). */
static const unsigned personalities[] = {0x0, 0x8, 0x20000, 0x20008, 0xffffffff};
#define VSOCK 40 /* AF_VSOCK, the socket family the default profile refuses */

static struct sock_filter prog[256];
static unsigned short len;

static void emit(unsigned short code, unsigned k, unsigned char jt, unsigned char jf) {
  prog[len++] = (struct sock_filter)BPF_JUMP(code, k, jt, jf);
}
static void load(size_t offset) { emit(BPF_LD | BPF_W | BPF_ABS, offset, 0, 0); }
static void jeq(unsigned k, unsigned char jt, unsigned char jf) { emit(BPF_JMP | BPF_JEQ | BPF_K, k, jt, jf); }
static void ret(unsigned action) { emit(BPF_RET | BPF_K, action, 0, 0); }
static void fail(int error) { ret(SECCOMP_RET_ERRNO | error); }
/* Both architectures are little-endian, and the kernel reads these arguments as 32-bit values. */
static void load_arg0(void) { load(offsetof(struct seccomp_data, args)); }

/* Jumps count the instructions to skip. */
static void build(int arch) {
  len = 0;
  load(offsetof(struct seccomp_data, arch));
  jeq(arches[arch].audit_arch, 5, 0);
  /* A 32-bit ABI (i386, arm) has other numbers: refuse it whole, as a kernel without it would. Only exit works, so
   * that such a program ends instead of crashing or spinning. */
  load(offsetof(struct seccomp_data, nr));
  jeq(1, 2, 0);
  jeq(arches[arch].compat_exit_group, 1, 0);
  fail(ENOSYS);
  ret(SECCOMP_RET_ALLOW);

  load(offsetof(struct seccomp_data, nr));
  if (arch == X86_64) {
    /* x32 shares the audit arch and marks its numbers with a bit. */
    emit(BPF_JMP | BPF_JGE | BPF_K, X32_BIT, 0, 1);
    fail(ENOSYS);
  }
  for (size_t i = 0; i < COUNT(denied); i++) {
    if (denied[i].nr[arch] == NONE) continue;
    jeq(denied[i].nr[arch], 0, 1);
    fail(denied[i].error);
  }

  jeq(arches[arch].clone, 0, 4);
  load_arg0();
  emit(BPF_JMP | BPF_JSET | BPF_K, CLONE_NEW_MASK, 0, 1);
  fail(EPERM);
  ret(SECCOMP_RET_ALLOW);

  jeq(arches[arch].socket, 0, 4);
  load_arg0();
  jeq(VSOCK, 0, 1);
  fail(EPERM);
  ret(SECCOMP_RET_ALLOW);

  jeq(arches[arch].personality, 0, COUNT(personalities) + 2);
  load_arg0();
  for (size_t i = 0; i < COUNT(personalities); i++) jeq(personalities[i], COUNT(personalities) - i, 0);
  fail(EPERM);
  ret(SECCOMP_RET_ALLOW);
}

#ifdef ORCH_GUARD_DUMP

int main(void) {
  static const char *const names[] = {[X86_64] = "x86_64", [AARCH64] = "aarch64"};
  printf("flags %u\n", INSTALL_FLAGS);
  for (int arch = X86_64; arch <= AARCH64; arch++) {
    build(arch);
    printf("%s\n", names[arch]);
    for (int i = 0; i < len; i++) printf("%u %u %u %u\n", prog[i].code, prog[i].jt, prog[i].jf, prog[i].k);
  }
  return 0;
}

#else

#if defined(__x86_64__) && !defined(__ILP32__)
#define NATIVE X86_64
#elif defined(__aarch64__) && !defined(__ILP32__) && !defined(__AARCH64EB__)
#define NATIVE AARCH64
#else
#error "orch-guard supports x86_64 and aarch64 only"
#endif

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: orch-guard <command> [args...]\n");
    return 125;
  }
  build(NATIVE);
  struct sock_fprog fprog = {.len = len, .filter = prog};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 || syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, INSTALL_FLAGS, &fprog) != 0) {
    fprintf(stderr, "orch-guard: cannot install the seccomp filter, not running %s: %s\n", argv[1], strerror(errno));
    return 125;
  }
  execvp(argv[1], argv + 1);
  int error = errno;
  fprintf(stderr, "orch-guard: %s: %s\n", argv[1], strerror(error));
  return error == ENOENT ? 127 : 126; /* as a shell does */
}

#endif
