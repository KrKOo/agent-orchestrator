// Pure helpers for taking finished work on a private copy to its GitHub upstream: the shell commands and the
// compare link. `title` and `body` of a handoff are agent text: they may only become URL parameters, never commands.
import { GitHubRepoName, shellQuote, type TaskHandoff } from "@orch/protocol";
import { encodePath, githubRepoUrl } from "./gitHost";

const GITHUB_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([^/?#\s]+\/[^/?#\s]+?)(?:\.git)?(?:[/?#].*)?$/i;

/** `owner/name` of a pasted GitHub URL (of the repository or a page in it); any other text unchanged. */
export function reduceGitHubUrl(text: string): string {
  const name = GITHUB_URL_RE.exec(text.trim())?.[1];
  return name !== undefined && GitHubRepoName.safeParse(name).success ? name : text;
}

/** Letters, digits, `-` and, for managed accounts, `_`. */
export function isGitHubUser(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(name);
}

export interface HandoffCommands {
  /** Clone the fork, apply the patch on the copied commit and commit it. */
  prepare: string;
  /** Optional: move the commit onto the upstream's current default branch. Before `push`, so nothing is force-pushed. */
  rebase: string;
  push: string;
}

/** Commands that put the patch on a branch of the user's fork, cloned with `gh` or with plain git; null for an invalid user. */
export function handoffCommands(handoff: TaskHandoff, via: { gh: true } | { user: string }): HandoffCommands | null {
  if ("user" in via && !isGitHubUser(via.user)) return null;
  const { upstream, baseSha, branch, defaultBranch, patchFile } = handoff;
  const name = upstream.slice(upstream.indexOf("/") + 1);
  // `./`: a repository name may start with `-`.
  const dir = shellQuote(`./${name}`);
  const clone =
    "user" in via
      ? [
          `git clone ${shellQuote(`https://github.com/${via.user}/${name}.git`)} ${dir}`,
          `cd ${dir}`,
          `git remote add upstream ${shellQuote(`https://github.com/${upstream}.git`)}`,
        ]
      : // `gh` adds the `upstream` remote itself.
        [`gh repo fork ${shellQuote(`https://github.com/${upstream}`)} --clone`, `cd ${dir}`];
  return {
    prepare: chain([
      ...clone,
      // An existing fork may be older than the copied commit and lack it.
      `git fetch upstream ${shellQuote(baseSha)}`,
      // From the copied commit, not the default branch: there the patch applies even when the upstream has moved.
      `git switch -c ${shellQuote(branch)} ${shellQuote(baseSha)}`,
      // `~` stays unquoted, or the shell would not expand it.
      `git apply --index ~/Downloads/${shellQuote(patchFile)}`,
      // No `-m`: the user pastes the title into the editor, so agent text never enters a command.
      "git commit",
    ]),
    rebase: chain([`git fetch upstream ${shellQuote(defaultBranch)}`, "git rebase FETCH_HEAD"]),
    push: `git push -u origin ${shellQuote(branch)}`,
  };
}

/**
 * One `&&` list: after a failed `cd` nothing may run in another repository, and the shell reads the whole paste before
 * `git commit` opens an editor that would swallow the remaining lines.
 */
function chain(commands: string[]): string {
  return commands.join(" &&\n");
}

/** Cap of the whole compare URL, below the usual 8 KB limit: GitHub's login redirect encodes it once more. */
export const COMPARE_URL_MAX = 6_000;

export interface CompareLink {
  url: string;
  /** What did not fit into the URL. Left out as a whole: a cut text would look complete in GitHub's form. */
  omitted: ("body" | "title")[];
}

/** GitHub's prefilled "open a pull request" page for the branch on `user`'s fork; null for an invalid user. */
export function compareLink(handoff: TaskHandoff, user: string): CompareLink | null {
  const repo = githubRepoUrl(handoff.upstream);
  if (repo === null || !isGitHubUser(user)) return null;
  const { title, body } = handoff;
  const base = `${repo}/compare/${encodePath(handoff.defaultBranch)}...${user}:${encodePath(handoff.branch)}`;
  // Not `encodeURIComponent`: it throws on broken Unicode.
  const link = (params: Record<string, string>) => `${base}?${new URLSearchParams({ expand: "1", ...params })}`;
  const full = link({ title, body });
  if (full.length <= COMPARE_URL_MAX) return { url: full, omitted: [] };
  const omitted: CompareLink["omitted"] = body === "" ? [] : ["body"];
  const titled = link({ title });
  if (titled.length <= COMPARE_URL_MAX) return { url: titled, omitted };
  return { url: link({}), omitted: [...omitted, "title"] };
}
