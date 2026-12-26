import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Compiles docker/sandbox-omp/orch-guard.c. The filter is checked in a BPF interpreter, for both architectures, with the
// syscall numbers of the kernel headers. NEVER make a denied call here, not even under the guard: these tests run in
// clusters that log such calls, and a bug in the filter would let one through. Skipped without cc or outside Linux.
const SOURCE = join(import.meta.dir, "../../../docker/sandbox-omp/orch-guard.c");
const cc = process.platform === "linux" ? Bun.which("cc") : null;

const EPERM = 1;
const ENOSYS = 38;
const ALLOW = "allow";

const DENIED: Record<string, number> = {
  ...Object.fromEntries(
    [
      "ptrace process_vm_readv process_vm_writev process_madvise pidfd_getfd kcmp unshare setns mount umount2 pivot_root chroot",
      "open_tree open_tree_attr move_mount fsopen fsconfig fsmount fspick mount_setattr open_by_handle_at quotactl quotactl_fd swapon swapoff",
      "bpf perf_event_open userfaultfd fanotify_init add_key request_key keyctl get_mempolicy set_mempolicy mbind",
      "set_mempolicy_home_node migrate_pages move_pages kexec_load kexec_file_load init_module finit_module delete_module reboot",
      "lookup_dcookie acct settimeofday clock_settime sethostname setdomainname syslog vhangup",
    ]
      .flatMap((names) => names.split(" "))
      .map((name) => [name, EPERM]),
  ),
  clone3: ENOSYS,
  statmount: ENOSYS,
  listmount: ENOSYS,
  io_uring_setup: ENOSYS,
  io_uring_enter: ENOSYS,
  io_uring_register: ENOSYS,
};
/** Denied calls that older kernel headers lack; numbers from golang.org/x/sys, the same on both architectures. */
const RECENT = { statmount: 457, listmount: 458, open_tree_attr: 467 };
const ORDINARY = (
  "read write openat close mmap mprotect munmap brk execve execveat exit exit_group futex prctl seccomp socket connect bind " +
  "sendmsg recvmsg wait4 waitid kill pipe2 dup3 epoll_pwait eventfd2 rt_sigaction rt_sigreturn ioctl getrandom memfd_create statx " +
  "sched_setaffinity prlimit64 rseq set_robust_list membarrier pidfd_open pidfd_send_signal close_range openat2 faccessat2 " +
  "inotify_init1 io_setup io_submit clock_gettime clock_nanosleep clock_adjtime adjtimex shmget landlock_create_ruleset clone personality"
).split(" ");

const INCLUDE = "/usr/include";
const ARCHES = {
  x86_64: {
    audit: 0xc000003e,
    foreign: { audit: 0x40000003, ptrace: 26, exitGroup: 252 }, // i386
    headers: [`${INCLUDE}/x86_64-linux-gnu/asm/unistd_64.h`, `${INCLUDE}/asm/unistd_64.h`],
    only: { iopl: EPERM, ioperm: EPERM, ustat: EPERM, sysfs: EPERM, uselib: EPERM } as Record<string, number>,
  },
  aarch64: {
    audit: 0xc00000b7,
    foreign: { audit: 0x40000028, ptrace: 26, exitGroup: 248 }, // arm
    // aarch64 uses the generic table, which every distribution's kernel headers contain.
    headers: [`${INCLUDE}/aarch64-linux-gnu/asm/unistd_64.h`, `${INCLUDE}/asm-generic/unistd.h`],
    only: {} as Record<string, number>,
  },
};
type Arch = keyof typeof ARCHES;

interface Insn {
  code: number;
  jt: number;
  jf: number;
  k: number;
}
interface Call {
  nr: number;
  arch: number;
  args?: bigint[];
}

/** Runs the classic BPF subset the filter uses over a `struct seccomp_data`; anything else throws. */
function evaluate(prog: Insn[], call: Call): number | typeof ALLOW {
  const data = new DataView(new ArrayBuffer(64));
  data.setUint32(0, call.nr, true);
  data.setUint32(4, call.arch, true);
  (call.args ?? []).forEach((arg, i) => data.setBigUint64(16 + i * 8, arg, true));
  let acc = 0;
  for (let pc = 0; ; pc++) {
    const insn = prog[pc];
    if (!insn) throw new Error(`ran off the program at ${pc}`);
    const jump = (taken: boolean) => {
      pc += taken ? insn.jt : insn.jf;
    };
    switch (insn.code) {
      case 0x20: // ld [k]
        acc = data.getUint32(insn.k, true);
        break;
      case 0x15: // jeq
        jump(acc === insn.k);
        break;
      case 0x35: // jge
        jump(acc >= insn.k);
        break;
      case 0x45: // jset
        jump((acc & insn.k) !== 0);
        break;
      case 0x06: // ret
        if (insn.k === 0x7fff0000) return ALLOW;
        if (insn.k >>> 16 === 0x0005) return insn.k & 0xffff; // SECCOMP_RET_ERRNO
        throw new Error(`unexpected action 0x${insn.k.toString(16)}`);
      default:
        throw new Error(`unexpected instruction 0x${insn.code.toString(16)}`);
    }
  }
}

/** The kernel headers' numbers, plus those of `RECENT` the headers do not have. */
function syscallNumbers(arch: Arch): Map<string, number> {
  const header = ARCHES[arch].headers.find((h) => existsSync(h));
  if (!header) throw new Error(`No kernel headers for ${arch}: ${ARCHES[arch].headers.join(", ")}`);
  const numbers = new Map<string, number>(Object.entries(RECENT));
  for (const [, name, nr] of readFileSync(header, "utf8").matchAll(/^#define __NR(?:3264)?_(\w+)\s+(\d+)\s*$/gm)) {
    if (name !== "syscalls") numbers.set(name!, Number(nr));
  }
  return numbers;
}

describe.skipIf(!cc)("orch-guard", () => {
  let dir: string;
  let guard: string;
  let installFlags: string | undefined;
  const programs = new Map<string, Insn[]>();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "guard-"));
    guard = join(dir, "orch-guard");
    const run = (argv: string[]) => {
      const res = Bun.spawnSync(argv);
      if (res.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${res.stderr}`);
      return res.stdout.toString();
    };
    const flags = ["-O2", "-Wall", "-Wextra", "-Werror"];
    run([cc!, ...flags, "-o", guard, SOURCE]);
    run([cc!, ...flags, "-DORCH_GUARD_DUMP", "-o", join(dir, "dump"), SOURCE]);
    let current: Insn[] = [];
    const [first, ...lines] = run([join(dir, "dump")]).trim().split("\n");
    installFlags = first;
    for (const line of lines) {
      const [code, jt, jf, k] = line.split(" ").map(Number);
      if (k === undefined) programs.set(line, (current = []));
      else current.push({ code: code!, jt: jt!, jf: jf!, k });
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("the filter is installed without flags, so the kernel does not log its refusals", () => {
    expect(installFlags).toBe("flags 0"); // SECCOMP_FILTER_FLAG_LOG is 2
  });

  describe.each(Object.keys(ARCHES) as Arch[])("filter for %s", (arch) => {
    const { audit, foreign, only } = ARCHES[arch];
    const call = (nr: number, ...args: bigint[]) => evaluate(programs.get(arch)!, { nr, arch: audit, args });
    const named = (name: string, ...args: bigint[]) => {
      const nr = syscallNumbers(arch).get(name);
      if (nr === undefined) throw new Error(`${name} is not in the ${arch} headers`);
      return call(nr, ...args);
    };

    test("denies exactly the listed syscalls", () => {
      const refused: Record<string, number> = {};
      for (const [name, nr] of syscallNumbers(arch)) {
        const result = call(nr);
        if (result !== ALLOW) refused[name] = result;
      }
      expect(refused).toEqual({ ...DENIED, ...only });
    });

    test("denies recent syscalls by number, whatever the headers define", () => {
      expect([457, 458, 467].map((nr) => call(nr))).toEqual([ENOSYS, ENOSYS, EPERM]);
    });

    test("allows ordinary syscalls", () => {
      expect(ORDINARY.filter((name) => named(name) !== ALLOW)).toEqual([]);
    });

    test("clone is denied only with a namespace flag", () => {
      expect(named("clone", 0x11n)).toBe(ALLOW); // fork: SIGCHLD
      expect(named("clone", 0x4111n)).toBe(ALLOW); // vfork-like: CLONE_VM | CLONE_VFORK | SIGCHLD
      expect(named("clone", 0x3d0f00n)).toBe(ALLOW); // glibc's pthread_create
      expect(named("clone", 0x50f00n)).toBe(ALLOW); // Go's threads
      for (const flag of [0x00020000n, 0x02000000n, 0x04000000n, 0x08000000n, 0x10000000n, 0x20000000n, 0x40000000n]) {
        expect(named("clone", flag | 0x11n)).toBe(EPERM);
      }
      // CLONE_NEWTIME's bit belongs to the exit signal in clone, which therefore cannot create a time namespace.
      expect(named("clone", 0x80n)).toBe(ALLOW);
      // Only the first argument holds flags.
      expect(named("clone", 0x11n, 0x7e020000n, 0x7e020000n)).toBe(ALLOW);
    });

    test("personality and socket are limited as in the default profile", () => {
      for (const value of [0n, 8n, 0x20000n, 0x20008n, 0xffffffffn]) expect(named("personality", value)).toBe(ALLOW);
      expect(named("personality", 0x0040000n)).toBe(EPERM); // ADDR_NO_RANDOMIZE
      for (const family of [1n, 2n, 10n, 16n]) expect(named("socket", family)).toBe(ALLOW); // unix, inet, inet6, netlink
      expect(named("socket", 40n)).toBe(EPERM); // AF_VSOCK
    });

    test("foreign ABIs can only exit", () => {
      const compat = (nr: number) => evaluate(programs.get(arch)!, { nr, arch: foreign.audit });
      expect(compat(1)).toBe(ALLOW);
      expect(compat(foreign.exitGroup)).toBe(ALLOW);
      for (const nr of [foreign.ptrace, 0, 4, 11, 120, 101, 117]) expect(compat(nr)).toBe(ENOSYS);
      if (arch === "x86_64") {
        // x32: the native numbers with bit 30, and its own from 512 (521: ptrace).
        for (const nr of [0, 101, 272, 521]) expect(call(0x40000000 + nr)).toBe(ENOSYS);
      }
      expect(call(0xffffffff)).toBe(arch === "x86_64" ? ENOSYS : ALLOW); // -1, which the kernel answers with ENOSYS
    });
  });

  // Live, with ordinary commands only.
  const run = (argv: string[], stdin = "") => {
    const res = Bun.spawnSync(argv, { stdin: Buffer.from(stdin) });
    return { code: res.exitCode, signal: res.signalCode, out: res.stdout.toString(), err: res.stderr.toString() };
  };
  const status = (argv: string[]) => {
    const { out } = run([...argv, "cat", "/proc/self/status"]);
    const field = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+)$`, "m").exec(out)?.[1]);
    return { noNewPrivs: field("NoNewPrivs"), seccomp: field("Seccomp"), filters: field("Seccomp_filters") };
  };

  test("adds one filter per level and sets no_new_privs", () => {
    const outside = status([]);
    expect(status([guard])).toEqual({ noNewPrivs: 1, seccomp: 2, filters: outside.filters + 1 });
    expect(status([guard, guard])).toEqual({ noNewPrivs: 1, seccomp: 2, filters: outside.filters + 2 });
    // Descendants keep it.
    expect(status([guard, "sh", "-c", '"$@"; exit $?', "sh"])).toEqual({ noNewPrivs: 1, seccomp: 2, filters: outside.filters + 1 });
  });

  test("passes argv, stdio, exit codes and signals through", () => {
    const argv = ["a b", "", "$HOME; exit 1", "--", "-x", "ü"];
    expect(run([guard, "printf", "[%s]", ...argv]).out).toBe(argv.map((a) => `[${a}]`).join(""));
    expect(run([guard, "cat"], "in\0put\n")).toMatchObject({ code: 0, out: "in\0put\n", err: "" });
    expect(run([guard, "sh", "-c", "echo e >&2; exit 42"])).toMatchObject({ code: 42, out: "", err: "e\n" });
    expect(run([guard, "sh", "-c", "kill -TERM $$"]).signal).toBe("SIGTERM");
  });

  test("does not run the command when the filter cannot be installed", () => {
    // The kernel caps the total size of a process's filters (32768 instructions, about 130 levels of this one), so an
    // inner guard's install fails.
    const nested = run([...Array<string>(400).fill(guard), "echo", "ran"]);
    expect(nested).toMatchObject({ code: 125, out: "" });
    expect(nested.err).toContain("orch-guard: cannot install the seccomp filter, not running");
  });

  test("names a command it cannot run", () => {
    expect(run([guard, "no-such-command"])).toMatchObject({ code: 127, err: "orch-guard: no-such-command: No such file or directory\n" });
    expect(run([guard, "/"]).code).toBe(126);
    expect(run([guard]).code).toBe(125);
  });

  test("Bun runs subprocesses, worker threads and timers under it", () => {
    const script = `
      const sub = await Bun.$\`echo sub\`.text();
      const worker = new Worker(URL.createObjectURL(new Blob(["postMessage('thread')"])));
      const msg = await new Promise((r) => (worker.onmessage = (e) => r(e.data)));
      worker.terminate();
      console.log(sub.trim(), msg);`;
    expect(run([guard, process.execPath, "-e", script])).toMatchObject({ code: 0, out: "sub thread\n" });
  });

  // Threads and subprocesses of the image's other toolchains, offline. Each prints "sub thread".
  const project = (name: string, files: Record<string, string>) => {
    const cwd = join(dir, name);
    mkdirSync(join(cwd, "src"), { recursive: true });
    for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
    return cwd;
  };
  const guarded = (argv: string[], cwd: string) => {
    const env = { ...process.env, GOTOOLCHAIN: "local", GOPROXY: "off", GOFLAGS: "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const res = Bun.spawnSync([guard, ...argv], { cwd, env });
    if (res.exitCode !== 0) throw new Error(`${argv.join(" ")} (${res.exitCode}): ${res.stderr}`);
    return res.stdout.toString();
  };
  const TOOL_TIMEOUT_MS = 120_000;

  test.skipIf(!Bun.which("node"))("node", () => {
    const script = `
      const { Worker } = require("node:worker_threads");
      const sub = require("node:child_process").execFileSync("echo", ["sub"], { encoding: "utf8" }).trim();
      new Worker('require("node:worker_threads").parentPort.postMessage("thread")', { eval: true }).on("message", (m) => console.log(sub, m));`;
    expect(guarded(["node", "-e", script], dir)).toBe("sub thread\n");
  }, TOOL_TIMEOUT_MS);

  test.skipIf(!Bun.which("python3"))("python3", () => {
    const script = [
      "import subprocess, threading",
      "out = [subprocess.check_output(['echo', 'sub'], text=True).strip()]",
      "t = threading.Thread(target=lambda: out.append('thread'))",
      "t.start(); t.join(); print(*out)",
    ].join("\n");
    expect(guarded(["python3", "-c", script], dir)).toBe("sub thread\n");
  }, TOOL_TIMEOUT_MS);

  test.skipIf(!Bun.which("git"))("git", () => {
    const cwd = project("git", { a: "a", b: "b" });
    guarded(["git", "init", "-q"], cwd);
    guarded(["git", "add", "."], cwd);
    guarded(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "sub thread"], cwd);
    guarded(["git", "-c", "pack.threads=4", "repack", "-adq"], cwd); // pack-objects as a threaded subprocess
    expect(guarded(["git", "log", "--format=%s"], cwd)).toBe("sub thread\n");
  }, TOOL_TIMEOUT_MS);

  test.skipIf(!Bun.which("go"))("go", () => {
    const main = `package main

import (
	"fmt"
	"os/exec"
	"runtime"
)

func main() {
	out, err := exec.Command("echo", "-n", "sub").Output()
	if err != nil {
		panic(err)
	}
	done := make(chan string)
	go func() { runtime.LockOSThread(); done <- "thread" }()
	fmt.Println(string(out), <-done)
}
`;
    expect(guarded(["go", "run", "main.go"], project("go", { "main.go": main }))).toBe("sub thread\n");
  }, TOOL_TIMEOUT_MS);

  test.skipIf(!Bun.which("cargo"))("cargo", () => {
    const main = `fn main() {
    let out = std::process::Command::new("echo").arg("sub").output().unwrap().stdout;
    let thread = std::thread::spawn(|| "thread").join().unwrap();
    println!("{} {}", String::from_utf8(out).unwrap().trim(), thread);
}
`;
    const cwd = project("cargo", { "Cargo.toml": '[package]\nname = "guarded"\nversion = "0.0.0"\nedition = "2021"\n', "src/main.rs": main });
    expect(guarded(["cargo", "run", "-q", "--offline"], cwd)).toBe("sub thread\n");
  }, TOOL_TIMEOUT_MS);
});
