// "Take to GitHub": how the user gets the finished work on a private copy into the upstream, where the orchestrator
// cannot push. Commands and links only show once the server's handoff was fetched and parsed.
import type { GiteaInfo, TaskHandoff } from "@orch/protocol";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ApiRequestError, api, errorMessage } from "../api";
import { githubRepoUrl, pullUrl } from "../gitHost";
import { CopyButton, MaybeLink, Modal, Skeleton, Tabs } from "../ui";
import { compareLink, handoffCommands, isGitHubUser } from "../upstream";
import { useToast } from "./Toast";

const GITHUB_USER_KEY = "orch.githubUser";
/** Some browsers read the object URL only after the click handler returned. */
const REVOKE_DELAY_MS = 10_000;

interface CopyTarget {
  taskId: string;
  /** `owner/name` on GitHub. */
  upstream: string;
  /** The copy, `owner/name` on Gitea, and the number of its final pull request. */
  repo: string;
  prNumber: number;
  gitea: GiteaInfo | null | undefined;
}

export function TakeToGitHub({ onClose, ...target }: CopyTarget & { onClose: () => void }) {
  const { taskId, upstream } = target;
  const handoff = useQuery({
    queryKey: ["task-handoff", taskId, upstream],
    queryFn: () => api.taskHandoff(taskId, upstream),
    // Every open fetches afresh: the final pull request may have changed. While open, only Retry does.
    gcTime: 0,
    staleTime: 0,
    refetchOnReconnect: false,
    // A 404 or 409 stays one; the panel has its own Retry.
    retry: false,
  });

  let content: ReactNode;
  if (handoff.isPending || handoff.isFetching) {
    content = <Skeleton rows={5} />;
  } else if (handoff.error) {
    const status = handoff.error instanceof ApiRequestError ? handoff.error.status : null;
    content = (
      <>
        <p className={`handoff-message ${status === 409 ? "" : "error"}`} role="alert">
          {status === 409 ? "No final pull request yet" : errorMessage(handoff.error)}
        </p>
        {status !== 404 && (
          <button
            type="button"
            className="btn"
            onClick={(e) => {
              // The button goes away while loading: keep the focus in the dialog, which handles Escape and Tab.
              e.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
              void handoff.refetch();
            }}
          >
            Retry
          </button>
        )}
      </>
    );
  } else {
    content = <HandoffSteps {...target} handoff={handoff.data} />;
  }
  return (
    <Modal title={`Take ${upstream} to GitHub`} onClose={onClose} wide>
      {content}
    </Modal>
  );
}

function HandoffSteps({ taskId, upstream, repo, prNumber, gitea, handoff }: CopyTarget & { handoff: TaskHandoff }) {
  const toast = useToast();
  const [via, setVia] = useState<"gh" | "git">("gh");
  const [name, setName] = useState(() => {
    const stored = localStorage.getItem(GITHUB_USER_KEY);
    return stored !== null && isGitHubUser(stored) ? stored : "";
  });
  const user = name.trim();
  const download = useMutation({
    mutationFn: () => api.taskPatch(taskId, upstream),
    onSuccess: (blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = handoff.patchFile;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
    },
    onError: (err) => toast(`Download failed: ${errorMessage(err)}`, { kind: "error" }),
  });
  const commands = handoffCommands(handoff, via === "gh" ? { gh: true } : { user });
  const compare = compareLink(handoff, user);
  const upstreamUrl = githubRepoUrl(handoff.upstream);

  return (
    <ol className="handoff-steps">
      <li>
        <h4>Review the change</h4>
        <p>
          Read the <MaybeLink href={pullUrl(gitea, repo, prNumber)}>final pull request #{prNumber}</MaybeLink> on Gitea.
        </p>
      </li>
      <li>
        <h4>Download the patch</h4>
        <button type="button" className="btn" disabled={download.isPending} onClick={() => download.mutate()}>
          <Download size={14} aria-hidden />
          {download.isPending ? "Downloading…" : "Download patch"}
        </button>
      </li>
      <li>
        <h4>Apply it to your fork</h4>
        <label className="field">
          <span>Your GitHub name</span>
          <input
            type="text"
            className="mono"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={name}
            aria-invalid={user !== "" && !isGitHubUser(user)}
            onChange={(e) => {
              setName(e.target.value);
              const next = e.target.value.trim();
              if (isGitHubUser(next)) localStorage.setItem(GITHUB_USER_KEY, next);
            }}
          />
          {user !== "" && !isGitHubUser(user) && <span className="error">This is not a valid GitHub name.</span>}
        </label>
        <Tabs
          label="Tool for the fork"
          tabs={[
            { id: "gh", label: "gh" },
            { id: "git", label: "git" },
          ]}
          value={via}
          onChange={setVia}
        />
        {via === "gh" ? (
          <p>The GitHub CLI creates the fork, or uses the one you have, and clones it.</p>
        ) : (
          <p>
            First <MaybeLink href={upstreamUrl && `${upstreamUrl}/fork`}>fork {handoff.upstream}</MaybeLink>, unless you have a
            fork already.
          </p>
        )}
        {commands ? (
          <>
            <CommandBlock label="Clone the fork and commit the patch" commands={commands.prepare} />
            <CommandBlock label="Optional: rebase onto the latest upstream" commands={commands.rebase} />
            <CommandBlock label="Push the branch" commands={commands.push} />
            <ul className="small muted">
              <li>Paste the title from step 4 as the commit message.</li>
              <li>
                Adjust the path if your browser saved the patch outside <code>~/Downloads</code> or renamed it.
              </li>
              <li>The commands assume that your fork has the same name as the upstream repository.</li>
            </ul>
          </>
        ) : (
          <p className="muted">Enter your GitHub name to see the commands.</p>
        )}
      </li>
      <li>
        <h4>Open the pull request</h4>
        <p className="handoff-message">{handoff.title}</p>
        <div className="row gap wrap">
          <CopyButton value={handoff.title} label="Copy title" />
          <CopyButton value={handoff.body} label="Copy body" />
        </div>
        {compare ? (
          <p>
            After the push,{" "}
            <a href={compare.url} target="_blank" rel="noreferrer">
              open the pull request on GitHub
            </a>
            .
            {compare.omitted.length > 0 && ` The ${compare.omitted.join(" and ")} did not fit into the link: copy and paste it there.`}
          </p>
        ) : (
          <p className="muted">Enter your GitHub name in step 3 to get the link.</p>
        )}
      </li>
    </ol>
  );
}

function CommandBlock({ label, commands }: { label: string; commands: string }) {
  return (
    <div className="handoff-commands">
      <div className="row gap">
        <span className="grow small">{label}</span>
        <CopyButton value={commands} title={`Copy: ${label}`} />
      </div>
      <pre className="mono">{commands}</pre>
    </div>
  );
}
