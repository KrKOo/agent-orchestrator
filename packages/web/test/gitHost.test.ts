import { describe, expect, test } from "bun:test";
import { type FlowDefinition, FlowDefinition as FlowDefinitionSchema, type FlowDefinitionInput, STEP_KINDS } from "@orch/protocol";
import { withTrigger, withWorkspaceKind } from "../src/components/InputsPanel";
import {
  branchUrl,
  githubRepoUrl,
  hostOptions,
  httpUrl,
  isGitea,
  pullNumber,
  pullUrl,
  repoUrl,
  stepKindsFor,
  taskRepoLabel,
  withCopy,
  withRepoHost,
  workspaceLabel,
} from "../src/gitHost";

const GITEA = { url: "https://git.test/prefix", org: "orch" };

const flow = (host: "github" | "gitea"): FlowDefinition => {
  // Typed, not cast: the schema's required fields are then checked here too.
  const input: FlowDefinitionInput = {
    name: "f",
    inputs: [
      { key: "repo", label: "Repo", type: "text", required: false },
      { key: "base", label: "Base", type: "text", required: false },
    ],
    workspace: { kind: "github_repo", host, repo: "orch/app", baseRef: "dev", access: "rw" },
    bindings: { "workspace.repo": "repo" },
    harness: { id: "omp", model: "anthropic/claude" },
    steps: [
      { id: "push", name: "Push", kind: "git_push" },
      {
        id: "pr",
        name: "PR",
        kind: host === "gitea" ? "gitea_pr" : "github_pr",
        titleFrom: "inputs.repo",
        bodyFrom: "inputs.repo",
        base: "dev",
        draft: true,
        bindings: { base: "base" },
      },
    ],
  };
  return FlowDefinitionSchema.parse(input);
};

const stored = { ...flow("github").workspace } as Record<string, unknown>;
delete stored.host;
/** As stored before Gitea support: read back unparsed, without `host`. */
const LEGACY = stored as FlowDefinition["workspace"] & { kind: "github_repo" };

describe("host of a workspace", () => {
  test("a stored workspace without a host is GitHub", () => {
    expect(isGitea(LEGACY)).toBe(false);
    expect(workspaceLabel(LEGACY)).toBe("github: orch/app");
    expect(stepKindsFor(LEGACY)).not.toContain("gitea_pr");
  });

  test("each host only offers its own pull request step", () => {
    const gitea = flow("gitea").workspace;
    expect(isGitea(gitea)).toBe(true);
    expect(stepKindsFor(gitea)).toEqual(STEP_KINDS.filter((k) => k !== "github_pr"));
    expect(stepKindsFor({ kind: "github_checkout" })).toEqual(STEP_KINDS.filter((k) => k !== "gitea_pr"));
  });

  test("Gitea is offered when configured or in use, and called unconfigured only when the server said so", () => {
    const labels = (gitea: Parameters<typeof hostOptions>[0], ws = flow("github").workspace) =>
      hostOptions(gitea, ws).find((o) => o.value === "gitea")?.label;
    expect(labels(GITEA)).toContain("cloned by the runner");
    expect(labels(null)).toBeUndefined();
    expect(labels(undefined)).toBeUndefined();
    const used = flow("gitea").workspace;
    expect(labels(null, used)).toContain("not configured");
    expect(labels(undefined, used)).not.toContain("not configured");
  });
});

describe("switching the workspace", () => {
  test("GitHub ↔ Gitea keeps repository, bindings and step fields; only the PR step's kind follows", () => {
    expect(withWorkspaceKind(flow("github"), "gitea")).toEqual(flow("gitea"));
    expect(withWorkspaceKind(flow("gitea"), "github")).toEqual(flow("github"));
  });

  test("leaving Gitea for a local path or a PR trigger leaves no gitea_pr", () => {
    const local = withWorkspaceKind(flow("gitea"), "local_path");
    expect(local.workspace.kind).toBe("local_path");
    expect(local.bindings).toBeUndefined();
    const pr = withTrigger(flow("gitea"), "github_pull_request");
    expect(pr.workspace.kind).toBe("github_checkout");
    for (const def of [local, pr]) expect(def.steps.map((s) => s.kind)).toEqual(["git_push", "github_pr"]);
  });

  test("picking the current kind changes nothing, even with a step of the wrong host", () => {
    const wrong = { ...flow("gitea"), steps: flow("github").steps };
    expect(withWorkspaceKind(wrong, "gitea")).toBe(wrong);
  });
});

test("withRepoHost drops the local clone on Gitea, where the server refuses one", () => {
  const local = { host: "github", github: "orch/app", localPath: "/src/app" } as const;
  expect(withRepoHost(local, "gitea")).toStrictEqual({ host: "gitea", github: "orch/app" });
  expect(withRepoHost(local, "github")).toStrictEqual(local);
});

describe("private copies", () => {
  test("only GitHub repositories are copied: a switch to Gitea drops the setting", () => {
    const copy = { host: "github", github: "acme/app", copy: true } as const;
    expect(withRepoHost(copy, "gitea")).toStrictEqual({ host: "gitea", github: "acme/app" });
    expect(withRepoHost(copy, "github")).toStrictEqual(copy);
  });

  test("turning a copy on drops the local clone, turning it off leaves no key", () => {
    const copy = withCopy({ host: "github", github: "acme/app", localPath: "/src/app" }, true);
    expect(copy).toStrictEqual({ host: "github", github: "acme/app", copy: true });
    expect(withCopy(copy, false)).toStrictEqual({ host: "github", github: "acme/app" });
  });

  test("a copy is listed under its upstream", () => {
    expect(taskRepoLabel({ host: "github", github: "acme/app" })).toBe("acme/app");
    expect(taskRepoLabel({ host: "gitea", github: "orch/app" })).toBe("gitea: orch/app");
    expect(taskRepoLabel({ host: "gitea", github: "orch/copy-01-app-ab", upstream: "acme/app" })).toBe("acme/app");
  });
});

test("githubRepoUrl links repository names only", () => {
  expect(githubRepoUrl("acme/my.app")).toBe("https://github.com/acme/my.app");
  for (const name of ["", "acme", "acme/app/pulls", "../app", "acme/..", "acme/app?x", "acme/a b", "https://evil.test/a"]) {
    expect(githubRepoUrl(name)).toBeNull();
  }
});

describe("Gitea links", () => {
  test("keep the path prefix and slashes, encode the rest", () => {
    expect(repoUrl(GITEA, "orch/app")).toBe("https://git.test/prefix/orch/app");
    expect(branchUrl(GITEA, "orch/app", "orch/a#b?c")).toBe("https://git.test/prefix/orch/app/src/branch/orch/a%23b%3Fc");
    expect(pullUrl(GITEA, "orch/app", 7)).toBe("https://git.test/prefix/orch/app/pulls/7");
  });

  test("no link without a known http(s) Gitea", () => {
    for (const gitea of [null, undefined, { url: "javascript:alert(1)", org: "orch" }]) {
      expect(repoUrl(gitea, "orch/app")).toBeNull();
      expect(branchUrl(gitea, "orch/app", "main")).toBeNull();
      expect(pullUrl(gitea, "orch/app", 7)).toBeNull();
    }
    expect(httpUrl("javascript:alert(1)")).toBeNull();
    expect(httpUrl("not a url")).toBeNull();
  });

  test("only the number is taken from the step output", () => {
    expect(pullNumber("http://gitea.internal:3000/orch/app/pulls/12\n")).toBe(12);
    expect(pullNumber("https://git.test/orch/app/pulls/12/files")).toBeNull();
    expect(pullNumber("done")).toBeNull();
  });
});
