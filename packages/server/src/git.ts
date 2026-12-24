// Host git of the server, used only to copy a public upstream to the configured Gitea (`copies.ts`).
// Nothing of the server's own environment or git config reaches it: the server's secrets are in both.
import { spawn } from "node:child_process";
import { dirname } from "node:path";

/** Kept from the end of each output stream; git's error is at the end. */
export const OUTPUT_TAIL_BYTES = 64 * 1024;

/** All git may see of the server's environment: how to find programs, the proxy and the CA certificates. */
const PASSED_ENV = [
  "PATH",
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
];

export class GitError extends Error {
  constructor(
    message: string,
    /** `missing`: there is no git; `aborted`: killed through `GitOptions.signal`; `failed`: git reported an error. */
    readonly kind: "missing" | "aborted" | "failed",
  ) {
    super(message);
    this.name = "GitError";
  }
}

export interface GitOptions {
  /** Working directory and `HOME`: an empty temp dir, so no `~/.netrc` applies. Must be a real path (no symlinks). */
  dir: string;
  /** `GIT_ALLOW_PROTOCOL`; tests add `file`. */
  protocols: string;
  signal?: AbortSignal;
  /** Sent to the remote as basic auth; redirects are then refused, since they would take it to another place. */
  token?: string;
}

const basicAuth = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

/** The whole environment of a git call. The token goes through `GIT_CONFIG_*`, so it is never in argv or on disk. */
export function gitEnv(opts: Pick<GitOptions, "dir" | "protocols" | "token">, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  Object.assign(out, {
    LC_ALL: "C",
    HOME: opts.dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: opts.protocols,
    // git must not take config from a repository around the temp dir.
    GIT_CEILING_DIRECTORIES: dirname(opts.dir),
  });
  if (opts.token !== undefined) {
    Object.assign(out, {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basicAuth(opts.token)}`,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    });
  }
  return out;
}

/** Collects the last `OUTPUT_TAIL_BYTES` of a stream. */
function tailOf(stream: NodeJS.ReadableStream): () => string {
  let tail = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > OUTPUT_TAIL_BYTES) tail = tail.subarray(-OUTPUT_TAIL_BYTES);
  });
  return () => tail.toString("utf8");
}

/**
 * Runs git and returns its trimmed stdout; throws `GitError`. git runs in its own process group, so an abort also
 * kills the helpers it started (`git-remote-https`, `index-pack`), which would keep downloading otherwise. The token
 * is cut out of errors: a remote or proxy may echo the request.
 */
export async function runGit(args: string[], opts: GitOptions): Promise<string> {
  const { signal, token } = opts;
  const what = `git ${args.find((a) => !a.startsWith("-")) ?? ""}`;
  if (signal?.aborted) throw new GitError(`${what} was stopped`, "aborted");
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args], {
    cwd: opts.dir,
    env: gitEnv(opts),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const stdout = tailOf(child.stdout);
  const stderr = tailOf(child.stderr);
  const kill = (): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is gone already.
    }
  };
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const { promise, resolve, reject } = Promise.withResolvers<string | null>();
    child.on("error", reject);
    // `close`, not `exit`: the output is complete only then.
    child.on("close", (code, killedBy) => resolve(code === 0 ? null : killedBy === null ? `exit code ${code}` : `killed by ${killedBy}`));
    const failure = await promise;
    if (failure === null) return stdout().trim();
    if (signal?.aborted) throw new GitError(`${what} was stopped`, "aborted");
    let text = stderr().trim();
    if (token !== undefined) text = text.replaceAll(token, "***").replaceAll(basicAuth(token), "***");
    throw new GitError(`${what} failed (${failure})${text ? `: ${text}` : ""}`, "failed");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") throw new GitError("git is not installed on the server", "missing");
    throw err;
  } finally {
    signal?.removeEventListener("abort", kill);
  }
}
