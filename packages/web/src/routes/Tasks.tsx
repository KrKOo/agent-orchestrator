// Tasks: a chat with a manager agent that plans work and drives child runs. List + "New task" form.
import type { GiteaInfo, RepoHost, TaskRepo, TaskSettings } from "@orch/protocol";
import { TASK_MESSAGE_MAX, TASK_TITLE_MAX, taskModelsOf } from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MessagesSquare, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { ApiRequestError, api, errorMessage } from "../api";
import { PathPicker } from "../components/PathPicker";
import { ModelProfileEditor, profilesQuery, UnavailableModels } from "../components/ModelProfileEditor";
import { type AttachmentState, TaskAttachments } from "../components/TaskAttachments";
import { useToast } from "../components/Toast";
import { taskRepoLabel, withCopy, withRepoHost } from "../gitHost";
import { EMPTY_PROFILE, namedModels, profileSummary, selectedProfile } from "../modelProfiles";
import { accountOf, type Account, createDefinitelyRefused, createUploadQueue, type UploadQueue, xhrTransport } from "../taskAttachments";
import { EmptyState, PageHeader, RelativeTime, Skeleton, StatusChip, usePageTitle } from "../ui";
import { reduceGitHubUrl } from "../upstream";

/**
 * One repo row of the form: `owner/name` and, on GitHub, optionally the host path of a local clone or work on a private
 * copy. The host select and the copy checkbox only show when the server has a Gitea.
 */
function RepoRow({
  repo,
  gitea,
  onChange,
  onRemove,
}: {
  repo: TaskRepo;
  gitea: GiteaInfo | null | undefined;
  onChange: (repo: TaskRepo) => void;
  onRemove: () => void;
}) {
  const [picking, setPicking] = useState(false);
  // An empty path is no path: the server reads a missing `localPath` as "the runner clones it" and rejects "".
  const setLocalPath = (path: string) => {
    const { localPath: _, ...rest } = repo;
    onChange(path.trim() === "" ? rest : { ...rest, localPath: path });
  };
  return (
    <div className="row gap wrap">
      {gitea && (
        <select aria-label="Repository host" value={repo.host} onChange={(e) => onChange(withRepoHost(repo, e.target.value as RepoHost))}>
          <option value="github">GitHub</option>
          <option value="gitea">Gitea</option>
        </select>
      )}
      <input
        type="text"
        placeholder={repo.host === "gitea" ? `${gitea?.org ?? "organization"}/name` : "owner/name"}
        aria-label={repo.host === "gitea" ? "Gitea repository" : "GitHub repository"}
        className="mono"
        value={repo.github}
        onChange={(e) => onChange({ ...repo, github: repo.host === "gitea" ? e.target.value : reduceGitHubUrl(e.target.value) })}
      />
      {repo.host === "gitea" || repo.copy ? (
        <span className="grow small muted">{repo.copy ? "copied to Gitea" : "cloned by the runner"}</span>
      ) : (
        <>
          <input
            type="text"
            placeholder="/absolute/path/to/clone (optional)"
            aria-label="Local clone path (optional)"
            className="mono grow"
            value={repo.localPath ?? ""}
            onChange={(e) => setLocalPath(e.target.value)}
          />
          <button type="button" className="btn small" onClick={() => setPicking(true)}>
            Browse…
          </button>
        </>
      )}
      <button type="button" className="icon-btn" aria-label="Remove repository" onClick={onRemove}>
        <Trash2 size={14} aria-hidden />
      </button>
      {gitea && repo.host !== "gitea" && (
        <div className="repo-copy">
          <label className="field inline">
            <input
              type="checkbox"
              checked={repo.copy ?? false}
              onChange={(e) => {
                setPicking(false);
                onChange(withCopy(repo, e.target.checked));
              }}
            />
            <span>Work in a private copy</span>
          </label>
          <p className="small muted">
            Copies the repository to Gitea and never writes to GitHub; you get a patch for your own fork. Public repositories
            only.
          </p>
        </div>
      )}
      {picking && (
        <PathPicker
          initialPath={repo.localPath ?? ""}
          onClose={() => setPicking(false)}
          onSelect={(path) => {
            setLocalPath(path);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}

const EMPTY_REPO: TaskRepo = { host: "github", github: "" };

/** What the form edits; the models come from the selected profile. */
type FormSettings = Omit<TaskSettings, "managerModels" | "modelPolicy">;

/** Defaults the server fills anyway; the form sends explicit values so the payload is stable. */
function defaultSettings(): FormSettings {
  return {
    repos: [EMPTY_REPO],
    interventions: "manager",
    merge: "auto",
    autoMergeFinal: false,
    allowNetworkModes: ["gateway_only", "allowlist"],
    maxParallelRuns: 3,
  };
}

function NewTask({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const profiles = useQuery(profilesQuery);
  const gitea = useQuery({ queryKey: ["gitea"], queryFn: api.gitea });
  /** The draft's account: the same `["me"]` query the sidebar uses, so a login elsewhere in the app is seen here. */
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, staleTime: Infinity });
  const account = accountOf(me.data);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [settings, setSettings] = useState<FormSettings>(defaultSettings);
  /** Null: the default profile. */
  const [profileId, setProfileId] = useState<string | null>(null);
  const [creatingProfile, setCreatingProfile] = useState(false);
  const profile = selectedProfile(profiles.data ?? [], profileId);
  const [errors, setErrors] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<AttachmentState>({ settled: true });
  /**
   * The draft's upload queue. The form creates and keeps it, so the create's outcome reaches it after the attachments
   * component unmounted (a ref to that component is `null` then). StrictMode runs the cleanup and the render again
   * while keeping refs: the queue the cleanup disposed is replaced, empty, on the next render.
   */
  const queueRef = useRef<UploadQueue | null>(null);
  if (queueRef.current === null || queueRef.current.disposed) {
    queueRef.current = createUploadQueue(xhrTransport, {
      // Read by the attachments component through `subscribe`; nothing to do here.
      changed() {},
      discarded: (id, owner) => void xhrTransport.discard(id, owner),
    });
  }
  const queue = queueRef.current;
  /** The create failed without the server refusing it: the task may exist, so this draft is not submitted again. */
  const [createUnknown, setCreateUnknown] = useState(false);
  const create = useMutation({
    // `attachmentIds` only when there are any: a task without files is created exactly as before. The ids go with
    // the create; the server claims them there, so a failed create leaves them staged for the retry.
    mutationFn: ({ models, account }: { models: ReturnType<typeof taskModelsOf>; account: Account }) => {
      // The ids are on their way: from here the draft is frozen, and an unmount meanwhile discards nothing. The
      // create sends exactly the ids the queue claims, in one step, so the queue knows which ones became the task's
      // and the two can never disagree about a file that settled in between.
      const attachmentIds = queue.claim();
      return api.createTask(
        { title: title.trim(), message, settings: { ...settings, ...models } },
        { account, attachmentIds },
      );
    },
    onSuccess: (task) => {
      // Before `onClose` unmounts the form: its cleanup would otherwise discard the ids the task was just created with.
      queue.release();
      qc.invalidateQueries({ queryKey: ["tasks"] });
      toast("Task created", { kind: "success" });
      onClose();
      // The task page is the chat; the list only leads there.
      navigate(`/tasks/${task.id}`);
    },
    onError: (err) => {
      // Only a refusal by the server proves the task was not created. On a network error or a 5xx the request may
      // have landed and claimed the ids, so the draft stays claimed: nothing can be discarded or re-sent, and the
      // user is told to check the task list before starting a new draft.
      const refused = createDefinitelyRefused(err instanceof ApiRequestError ? err.status : null);
      // Through the queue the form holds: it still exists after the attachments component unmounted, so a refusal
      // that arrives then still discards the staged ids (a disposed, claimed queue keeps them until this moment).
      if (refused) queue.unclaim();
      else setCreateUnknown(true);
      // Validation failures carry `{errors}` (ApiRequestError); anything else is one message via toast.
      const list = err instanceof ApiRequestError && err.errors.length ? err.errors : [];
      setErrors(list);
      if (list.length === 0) toast(`Create failed: ${errorMessage(err)}`, { kind: "error" });
    },
  });
  const noRepos = settings.repos.some((r) => r.github.trim() === "");
  // Attachments block submit while one is pending or failed; without the account the create could not be bound.
  // After an unknown outcome this draft is not submitted again: that could create the task twice.
  const canCreate =
    title.trim() !== "" && message.trim() !== "" && !noRepos && attachments.settled && account !== null && !createUnknown;

  return (
    <div className="task-new">
      {/* Cancel is disabled while creating: unmounting the form mid-create would abandon the draft under the request. */}
      <PageHeader
        title="New task"
        actions={
          <button type="button" className="btn" disabled={create.isPending} onClick={onClose}>
            Cancel
          </button>
        }
      />
      {errors.length > 0 && (
        <ul className="error-list">
          {errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          // One create at a time: a second submit must not claim the staged ids twice.
          if (canCreate && profile && !create.isPending) {
            create.mutate({ models: taskModelsOf(profile), account: account! });
          }
        }}
      >
        <label className="field">
          <span>Title</span>
          <input
            type="text"
            maxLength={TASK_TITLE_MAX}
            placeholder="What should the manager get done?"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            autoFocus
          />
        </label>
        <label className="field">
          <span>First message</span>
          <textarea
            rows={4}
            maxLength={TASK_MESSAGE_MAX}
            placeholder="Describe the goal, constraints and pointers. The manager reads this before it plans."
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </label>
        <div className="field">
          <span>Repositories (the first one is the manager's read-only workspace)</span>
          <p className="small muted">
            Without a local path the runner clones the repository.
            {gitea.data && (
              <>
                {" "}
                Gitea repositories must be in the organization <span className="mono">{gitea.data.org}</span>.
              </>
            )}
          </p>
          {settings.repos.map((repo, i) => (
            <RepoRow
              key={i}
              repo={repo}
              gitea={gitea.data}
              onChange={(next) =>
                setSettings({ ...settings, repos: settings.repos.map((r, j) => (j === i ? next : r)) })
              }
              onRemove={() => setSettings({ ...settings, repos: settings.repos.filter((_, j) => j !== i) })}
            />
          ))}
          <button
            type="button"
            className="btn small"
            onClick={() => setSettings({ ...settings, repos: [...settings.repos, EMPTY_REPO] })}
          >
            <Plus size={13} aria-hidden />
            Add repository
          </button>
        </div>
        <div className="grid2">
          <label className="field">
            <span>Interventions</span>
            <select
              value={settings.interventions}
              onChange={(e) => setSettings({ ...settings, interventions: e.target.value as TaskSettings["interventions"] })}
            >
              <option value="manager">handled by the manager</option>
              <option value="user">the user answers</option>
            </select>
          </label>
          <label className="field">
            <span>Merge mode</span>
            <select
              value={settings.merge}
              onChange={(e) => setSettings({ ...settings, merge: e.target.value as TaskSettings["merge"] })}
            >
              <option value="auto">auto (the manager picks)</option>
              <option value="integration">integration branch</option>
              <option value="direct">straight to the default branch</option>
            </select>
          </label>
        </div>
        <label className="field inline">
          <input
            type="checkbox"
            checked={settings.autoMergeFinal}
            onChange={(e) => setSettings({ ...settings, autoMergeFinal: e.target.checked })}
          />
          <span>Let the manager merge the final PR into the default branch</span>
        </label>
        <div className="field">
          <span id="task-profile-label">Model profile</span>
          {profiles.isPending ? (
            <p className="small muted">Loading profiles…</p>
          ) : !profiles.data ? (
            <p className="error">{errorMessage(profiles.error)}</p>
          ) : profile ? (
            <>
              <select aria-labelledby="task-profile-label" value={profile.id} onChange={(e) => setProfileId(e.target.value)}>
                {profiles.data.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.isDefault ? " (default)" : ""}
                  </option>
                ))}
              </select>
              <p className="small muted profile-summary">
                {profileSummary(profile)} · {/* A new tab: leaving the page would lose the form. */}
                <Link to="/settings" target="_blank">
                  Manage profiles
                </Link>
              </p>
              <UnavailableModels models={namedModels(taskModelsOf(profile).managerModels, profile)} />
            </>
          ) : (
            <>
              <p className="small muted">A profile sets which models the manager and its runs use. You need one to create a task; later tasks reuse it.</p>
              <button type="button" className="btn small" onClick={() => setCreatingProfile(true)}>
                <Plus size={13} aria-hidden />
                Create your first model profile
              </button>
            </>
          )}
        </div>
        <label className="field">
          <span>Max parallel runs</span>
          <input
            type="number"
            min={1}
            max={20}
            value={settings.maxParallelRuns}
            onChange={(e) => setSettings({ ...settings, maxParallelRuns: Number(e.target.value) })}
          />
        </label>
        {me.isPending ? (
          <p className="small muted">Loading your account…</p>
        ) : me.data === undefined ? (
          <p className="error">{errorMessage(me.error)}</p>
        ) : (
          <TaskAttachments queue={queue} account={account} onChange={setAttachments} />
        )}
        {createUnknown && (
          <p className="error" role="alert">
            The server did not confirm the create, so the task may already exist. Check the task list before starting
            a new draft; this one cannot be submitted again.
          </p>
        )}
        {create.error && (
          <p className="error" role="alert">
            {errorMessage(create.error)}
          </p>
        )}
        <div className="row gap">
          <button type="submit" className="btn primary" disabled={!canCreate || !profile || create.isPending}>
            {create.isPending ? "Creating…" : "Create task"}
          </button>
        </div>
      </form>
      {/* Outside the form: its submit would bubble into this one and create the task. */}
      {creatingProfile && (
        <ModelProfileEditor initial={EMPTY_PROFILE} onClose={() => setCreatingProfile(false)} onSaved={(p) => setProfileId(p.id)} />
      )}
    </div>
  );
}

export function Tasks() {
  usePageTitle("Tasks");
  const [creating, setCreating] = useState(false);
  // Archived tasks are hidden by default; the toggle lists them too, so they can be opened and reopened.
  const [showArchived, setShowArchived] = useState(false);
  const tasks = useQuery({
    queryKey: showArchived ? ["tasks", "archived"] : ["tasks"],
    queryFn: () => api.listTasks(showArchived),
    refetchInterval: 5000,
  });

  return (
    <div className="page">
      <PageHeader
        title="Tasks"
        subtitle="A chat with a manager agent that plans work and runs it through your flows."
        actions={
          <>
            <label className="field inline">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              <span>Show archived</span>
            </label>
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>
              <Plus size={15} aria-hidden />
              New task
            </button>
          </>
        }
      />
      {creating && <NewTask onClose={() => setCreating(false)} />}
      {tasks.isPending ? (
        <Skeleton rows={4} />
      ) : tasks.error && !tasks.data ? (
        <p className="error">{errorMessage(tasks.error)}</p>
      ) : !tasks.data || tasks.data.length === 0 ? (
        <EmptyState
          icon={<MessagesSquare size={32} />}
          title="No tasks yet"
          action={
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>
              Create your first task
            </button>
          }
        >
          Describe a goal in plain language; the manager plans it and drives runs.
        </EmptyState>
      ) : (
        <div role="table" aria-label="Tasks" className="list">
          <div role="row" className="list-grid tasks-grid list-head">
            <div role="columnheader" className="cell-status">
              Status
            </div>
            <div role="columnheader" className="cell-name">
              Title
            </div>
            <div role="columnheader" className="cell-meta">
              Repos
            </div>
            <div role="columnheader" className="cell-created">
              Updated
            </div>
          </div>
          {tasks.data.map((t) => (
            <div role="row" key={t.id} className="list-grid tasks-grid list-row">
              <div role="cell" className="cell-status">
                <StatusChip status={t.status} />
              </div>
              <div role="cell" className="cell-name">
                {/* The row's link: its ::after stretches over the whole row (see list pages CSS). */}
                <Link to={`/tasks/${t.id}`} className="list-row-link run-name">
                  {t.title}
                </Link>
              </div>
              <div role="cell" className="cell-meta small muted">
                {t.settings.repos.map(taskRepoLabel).join(", ")}
              </div>
              <div role="cell" className="cell-created">
                <RelativeTime ts={t.updatedAt} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
