import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv, OUTPUT_TAIL_BYTES, runGit } from "../src/git";

const TOKEN = "gitea-secret";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");

let dir: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "orch-git-")));
  env = { ...process.env };
});
afterEach(() => {
  for (const name of ["PATH", "NO_PROXY", "no_proxy"]) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Puts a `git` that runs `script` before the real one. */
function fakeGit(script: string): void {
  writeFileSync(join(dir, "git"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(dir, "git"), 0o755);
  process.env.PATH = `${dir}:${env.PATH}`;
}

describe("runGit", () => {
  test("the environment is an allowlist: no server secrets, home or git config", () => {
    const host = { PATH: "/bin", https_proxy: "http://proxy", SSL_CERT_FILE: "/ca.pem", HOME: "/root", ORCH_GITEA_TOKEN: "x", GIT_DIR: "/repo", GIT_SSH_COMMAND: "evil" };
    const out = gitEnv({ dir: "/tmp/copy", protocols: "http:https" }, host);
    expect(out).toEqual({
      PATH: "/bin",
      https_proxy: "http://proxy",
      SSL_CERT_FILE: "/ca.pem",
      LC_ALL: "C",
      HOME: "/tmp/copy",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "http:https",
      GIT_CEILING_DIRECTORIES: "/tmp",
    });
  });

  test("the token is not in argv, and errors carry neither it nor its header form", async () => {
    fakeGit(`echo "$@" > ${dir}/argv; echo "remote: ${TOKEN} $GIT_CONFIG_VALUE_0" >&2; exit 1`);
    const err: Error = await runGit(["push", "https://git.test/orch/app.git"], { dir, protocols: "https", token: TOKEN }).then(
      () => new Error("did not fail"),
      (e) => e,
    );
    expect(err.message).toBe("git push failed (exit code 1): remote: *** Authorization: Basic ***");
    const argv = readFileSync(join(dir, "argv"), "utf8");
    expect(argv).toContain("https://git.test/orch/app.git");
    expect(argv).not.toContain(TOKEN);
    expect(argv).not.toContain(BASIC);
  });

  test("keeps the end of long output", async () => {
    fakeGit(`head -c ${OUTPUT_TAIL_BYTES * 3} /dev/zero | tr '\\0' x >&2; echo "fatal: the reason" >&2; exit 128`);
    const err: Error = await runGit(["clone"], { dir, protocols: "https" }).catch((e) => e);
    expect(err.message).toEndWith("xfatal: the reason");
    expect(err.message.length).toBeLessThan(OUTPUT_TAIL_BYTES + 100);
  });

  test("an abort also kills what git started", async () => {
    fakeGit(`sleep 60 & echo $! > ${dir}/pid.tmp; mv ${dir}/pid.tmp ${dir}/pid; wait`);
    const abort = new AbortController();
    const run = runGit(["clone"], { dir, protocols: "https", signal: abort.signal });
    while (!existsSync(join(dir, "pid"))) await Bun.sleep(5);
    abort.abort();
    // Settles only once every holder of the output pipes is gone, the `sleep` included.
    await expect(run).rejects.toMatchObject({ kind: "aborted" });
  });

  test("says when git is not installed", async () => {
    process.env.PATH = dir;
    await expect(runGit(["clone"], { dir, protocols: "https" })).rejects.toMatchObject({ kind: "missing", message: "git is not installed on the server" });
  });

  test("a push sends the token but follows no redirect with it", async () => {
    process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
    const seen: { path: string; auth: string | null }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname, search } = new URL(req.url);
        seen.push({ path: pathname, auth: req.headers.get("authorization") });
        return Response.redirect(`/elsewhere${pathname}${search}`, 302);
      },
    });
    try {
      const opts = { dir, protocols: "http" };
      await runGit(["init", "--bare", "--quiet", "repo.git"], opts);
      const push = ["--git-dir=repo.git", "push", `http://127.0.0.1:${server.port}/orch/app.git`, "+refs/heads/*:refs/heads/*"];
      await expect(runGit(push, { ...opts, token: TOKEN })).rejects.toMatchObject({ kind: "failed" });
      expect(seen).toEqual([{ path: "/orch/app.git/info/refs", auth: `Basic ${BASIC}` }]);
    } finally {
      await server.stop(true);
    }
  });
});
