// TaskView: the task chat (manager messages, event notices, ask_user buttons) plus a live "Manager
// working" strip and a side pane with the task's child runs, settings and actions.
import {
  copyKey,
  type GiteaInfo,
  integrationKey,
  type RunRow,
  storedIntegrationKey,
  TASK_MESSAGE_MAX,
  type TaskMessage,
  type TaskRepo,
  type TaskRow,
  type TaskStreamItem,
} from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, CheckCircle2, RotateCcw, SendHorizonal } from "lucide-react";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { api, errorMessage } from "../api";
import { LongText } from "../components/LongText";
import { TakeToGitHub } from "../components/TakeToGitHub";
import { TaskModelFacts } from "../components/TaskModelFacts";
import { useToast } from "../components/Toast";
import { githubRepoUrl, pullUrl, repoUrl } from "../gitHost";
import { modelsSummary, modelsTitle, runModels } from "../runModels";
import { applyTaskItems, childRuns, childRunsOf, initialTaskState, managerTail, type TaskState } from "../taskState";
import { atLogBottom, stackedLayout, visibleBox } from "../taskLayout";
import {
  Collapsible,
  EmptyState,
  MaybeLink,
  PageHeader,
  RelativeTime,
  Skeleton,
  StatusChip,
  formatTime,
  useMediaQuery,
  usePageTitle,
} from "../ui";
import { useTaskStream } from "../ws";

/** Max characters of the "Manager working" strip. */
const TAIL_CHARS = 400;

/** One chat message; `event` ones render compact and collapsible. */
function ChatMessage({ message }: { message: TaskMessage }) {
  const runLink = message.runId && (
    <Link to={`/runs/${message.runId}`} className="task-msg-run small">
      run {message.runId.slice(-8)}
    </Link>
  );
  const meta = (
    <>
      <strong className="task-msg-role">{message.role}</strong>
      <time dateTime={new Date(message.ts).toISOString()}>{formatTime(message.ts)}</time>
    </>
  );
  if (message.role === "event") {
    // The run link sits beside the Collapsible: its summary is a <button>, which must not contain a link
    // (and a click on the link would toggle the panel).
    return (
      <div className={`task-msg task-msg-event ${message.event ?? ""}`}>
        <Collapsible summary={<span className="task-msg-head muted small">{meta}</span>}>
          <div className="task-msg-text">{message.text}</div>
        </Collapsible>
        {runLink}
      </div>
    );
  }
  return (
    <div className={`task-msg task-msg-${message.role}`}>
      <span className="task-msg-head muted small">
        {meta}
        {runLink}
      </span>
      {message.choice && <div className="small muted">picked “{message.choice}”</div>}
      {/* Manager replies are agent output: rendered as Markdown like a run transcript's text. */}
      {message.role === "manager" ? (
        <LongText className="task-msg-text" text={message.text} markdown />
      ) : (
        <div className="task-msg-text">{message.text}</div>
      )}
    </div>
  );
}

/** Answer buttons of a manager `ask_user`; picking posts the choice answer. */
function ChoiceButtons({
  message,
  answered,
  onPick,
  disabled,
}: {
  message: TaskMessage;
  /** A user message already picked an answer (or the task moved on): the buttons stay as history. */
  answered: boolean;
  onPick: (choice: string) => void;
  disabled: boolean;
}) {
  if (message.role !== "manager" || !message.choices || message.answerTo !== undefined) return null;
  return (
    <div className="row gap wrap task-choices">
      {message.choices.map((c) => (
        <button key={c.id} type="button" className="btn small" disabled={answered || disabled} onClick={() => onPick(c.id)}>
          {c.label}
        </button>
      ))}
    </div>
  );
}

function ManagerStrip({ state, runId }: { state: TaskState; runId: string | null }) {
  const tail = managerTail(state, TAIL_CHARS);
  // Live while the task's current manager run holds a runner; the tail text may still be empty.
  const status = runId !== null ? state.runs[runId]?.status : undefined;
  const live = status === "assigned" || status === "running";
  if (!live) return null;
  return (
    <div className="task-working small muted">
      <span className="dot dot-on" aria-hidden />
      <strong>Manager working</strong>
      {tail && <span className="task-working-tail">{tail}</span>}
      {runId && (
        <Link to={`/runs/${runId}`} className="task-working-link">
          open run
        </Link>
      )}
    </div>
  );
}

/** State of the private copy of `upstream`; nothing for a task stored without a record of it. */
function CopyState({ task, upstream, first }: { task: TaskRow; upstream: string; first: boolean }) {
  // Tasks stored before copies existed may lack the field.
  const copy = task.copies?.[copyKey(upstream)];
  if (!copy) return null;
  if (copy.status === "ready") return <div className="muted">Ready</div>;
  if (copy.status === "copying") {
    return (
      <div className="muted">
        Copying from GitHub…{first && " The manager starts when the copy is ready."}
      </div>
    );
  }
  return (
    <>
      {/* May quote git and the hosts: plain text only. */}
      <div className="error pre-wrap">Copying failed{copy.error && `: ${copy.error}`}</div>
      <div className="muted">
        {task.status === "archived" ? "Reopen the task to try again." : "Send a message to try again."}
      </div>
    </>
  );
}

/** One repository of the task: its links, its copy's state, the integration branch and the final pull request. */
function RepoEntry({
  task,
  repo,
  first,
  gitea,
  onTakeToGitHub,
}: {
  task: TaskRow;
  repo: TaskRepo;
  /** The manager's own workspace. */
  first: boolean;
  gitea: GiteaInfo | null | undefined;
  onTakeToGitHub: (upstream: string) => void;
}) {
  const { upstream } = repo;
  const integration = task.integration[storedIntegrationKey(task.integration, repo)];
  const onGitea = repo.host === "gitea";
  const finalPr = integration?.finalPr;
  const name = (
    <MaybeLink href={onGitea ? repoUrl(gitea, repo.github) : null}>
      <span className="mono">{repo.github}</span>
    </MaybeLink>
  );
  return (
    <li>
      {upstream === undefined ? (
        <>
          {name}
          <div className="muted">{repo.localPath ?? (onGitea ? "on Gitea, cloned by the runner" : "cloned by the runner")}</div>
        </>
      ) : (
        <>
          <MaybeLink href={githubRepoUrl(upstream)}>
            <span className="mono">{upstream}</span>
          </MaybeLink>
          <div className="muted">private copy on Gitea: {name}</div>
          <CopyState task={task} upstream={upstream} first={first} />
        </>
      )}
      {integration && (
        <div className="muted">
          integration <span className="mono">{integration.branch}</span>
          {finalPr && (
            <>
              {" "}
              · final <MaybeLink href={onGitea ? pullUrl(gitea, repo.github, finalPr.number) : finalPr.url}>#{finalPr.number}</MaybeLink>
            </>
          )}
        </div>
      )}
      {upstream !== undefined && finalPr && (
        <button type="button" className="btn small" onClick={() => onTakeToGitHub(upstream)}>
          Take to GitHub
        </button>
      )}
    </li>
  );
}

/** The run's models on one line; all of them in the tooltip. */
function RunModelsLine({ run }: { run: RunRow }) {
  const models = runModels(run.definition.harness);
  return (
    <div className="task-run-models muted small" title={modelsTitle(models)}>
      {modelsSummary(models)}
    </div>
  );
}

function TaskViewInner({ taskId }: { taskId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const detail = useQuery({ queryKey: ["task", taskId], queryFn: () => api.getTask(taskId) });
  const [state, setState] = useState<TaskState>(initialTaskState);
  const shownTask = state.task ?? detail.data?.task;
  const scratchRepo = shownTask?.scratchRepo ?? null;
  const usesGitea = scratchRepo !== null || (shownTask?.settings.repos.some((r) => r.host === "gitea") ?? false);
  const gitea = useQuery({ queryKey: ["gitea"], queryFn: api.gitea, enabled: usesGitea });
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  /** Upstream of the copy whose "Take to GitHub" panel is open. */
  const [handoffOf, setHandoffOf] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const headerContentRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const detailsRef = useRef<HTMLElement>(null);
  const detailsContentRef = useRef<HTMLDivElement>(null);
  /** Whether the chat log is scrolled to (near) its end; only then do new messages scroll it. */
  const atBottom = useRef(true);
  useVisibleHeight();
  // The main view (and so the elements useStackedHeights measures) renders once the task has loaded.
  const viewMounted = detail.data !== undefined;
  useStackedHeights(
    useMediaQuery("(max-width: 1023px)"),
    viewMounted,
    headerRef,
    headerContentRef,
    composerRef,
    detailsRef,
    detailsContentRef,
  );

  const onItems = useCallback((items: TaskStreamItem[]) => {
    setState((prev) => applyTaskItems(prev, items));
  }, []);
  const connected = useTaskStream(taskId, onItems);

  // A batch touching the task row also refreshes the REST cache other pages read (e.g. the nav badge).
  useEffect(() => {
    if (state.task === null) return;
    qc.setQueryData(["task", taskId], {
      task: state.task,
      messages: state.messages.length > 0 ? state.messages : detail.data?.messages ?? [],
      runs: childRuns(state),
    });
  }, [state.task, qc, taskId]);

  // Keep the chat scrolled to the newest message while the user is at (or near) the bottom.
  useEffect(() => {
    const el = bottomRef.current?.parentElement;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [state.messages.length, state.managerTranscript?.items.length]);
  // The log's own size changes with the keyboard, rotation and the details pane: keep following the newest
  // message only while the reader is at the end, so an earlier message is never scrolled away from them.
  // The log exists only once the task has loaded (a pending task shows a skeleton): viewMounted.
  useEffect(() => {
    const el = bottomRef.current?.parentElement;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewMounted]);

  const post = useMutation({
    mutationFn: (body: { text: string } | { choice: string; answerTo: number }) =>
      api.postTaskMessage(taskId, body),
    onSettled: () => {
      setSending(false);
      void detail.refetch();
    },
    onError: (err) => toast(`Send failed: ${errorMessage(err)}`, { kind: "error" }),
  });

  const setStatus = useMutation({
    mutationFn: (status: "active" | "done" | "archived") => api.updateTask(taskId, { status }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["tasks"] });
      void detail.refetch();
    },
    onError: (err) => toast(errorMessage(err), { kind: "error" }),
  });

  const send = () => {
    const body = text.trim();
    if (body === "" || sending) return;
    setSending(true);
    // Follow the reply. The text is cleared only once the server took it, so a failed send can be retried;
    // anything typed meanwhile stays.
    atBottom.current = true;
    post.mutate({ text: body }, { onSuccess: () => setText((cur) => (cur.trim() === body ? "" : cur)) });
  };

  usePageTitle(state.task ? `Task · ${state.task.title}` : "Task");

  if (detail.isPending) {
    return (
      <div className="page">
        <Skeleton rows={5} />
      </div>
    );
  }
  if (detail.error && !detail.data) {
    return (
      <div className="page">
        <EmptyState title="Task not available">{errorMessage(detail.error)}</EmptyState>
      </div>
    );
  }

  const task = state.task ?? detail.data!.task;
  // The stream's backlog carries the whole chat; fall back to REST while the socket connects.
  const messages = state.messages.length > 0 ? state.messages : detail.data!.messages;
  // Same for the child runs: the stream upserts full rows, REST's list is the offline fallback.
  const runs = Object.keys(state.runs).length > 0 ? childRuns(state) : childRunsOf(detail.data!.runs);
  const managerRunId = task.managerRunId;
  const needsInput = task.status === "needs_input";
  // The newest ask_user question (with its choices).
  const lastQuestion = [...messages].reverse().find((m) => m.role === "manager" && m.answerTo === undefined && m.choices !== undefined);
  /**
   * The only question whose buttons still answer: the newest one, while no user message follows it (a pick or a
   * free-text reply answers it). Older questions keep their buttons as history, disabled: picking there would send
   * the manager an outdated answer.
   */
  const openQuestionSeq =
    lastQuestion && !messages.some((m) => m.role === "user" && m.seq > lastQuestion.seq) ? lastQuestion.seq : null;
  // Built from the configured URL: the stored one is Gitea's own ROOT_URL, which browsers may not reach.
  const scratchUrl = scratchRepo && repoUrl(gitea.data, scratchRepo.repo);
  const handoffRepo = handoffOf === null ? undefined : task.settings.repos.find((r) => r.upstream === handoffOf);
  const handoffPr = handoffRepo && task.integration[storedIntegrationKey(task.integration, handoffRepo)]?.finalPr;

  return (
    <div className="task-view">
      <header ref={headerRef} className="task-header">
        <div ref={headerContentRef} className="task-header-content">
          <PageHeader
            title={task.title}
            subtitle={
              <>
                <StatusChip status={task.status} /> <RelativeTime ts={task.updatedAt} />
                {needsInput && <span className="muted"> — the manager is waiting for you</span>}
              </>
            }
            actions={
              <>
                {task.status !== "done" && task.status !== "archived" && (
                  <button type="button" className="btn" disabled={setStatus.isPending} onClick={() => setStatus.mutate("done")}>
                    <CheckCircle2 size={14} aria-hidden />
                    Mark done
                  </button>
                )}
                {(task.status === "done" || task.status === "archived") && (
                  <button type="button" className="btn" disabled={setStatus.isPending} onClick={() => setStatus.mutate("active")}>
                    <RotateCcw size={14} aria-hidden />
                    Reopen
                  </button>
                )}
                {task.status !== "archived" && (
                  <button type="button" className="btn danger" disabled={setStatus.isPending} onClick={() => setStatus.mutate("archived")}>
                    <Archive size={14} aria-hidden />
                    Archive
                  </button>
                )}
              </>
            }
          />
        </div>
      </header>
      <div className="task-body">
        <div className="task-chat">
          <div
            className="task-log"
            onScroll={(e) => {
              const el = e.currentTarget;
              atBottom.current = atLogBottom(el.scrollTop, el.scrollHeight, el.clientHeight);
            }}
          >
            {messages.map((m) => (
              <div key={m.seq}>
                <ChatMessage message={m} />
                <ChoiceButtons
                  message={m}
                  answered={m.seq !== openQuestionSeq}
                  disabled={sending || post.isPending}
                  onPick={(choice) => post.mutate({ choice, answerTo: m.seq })}
                />
              </div>
            ))}
            <ManagerStrip state={state} runId={managerRunId} />
            <div ref={bottomRef} />
          </div>
          <div ref={composerRef} className="task-composer">
            <textarea
              aria-label="Message the task"
              rows={3}
              // An archived task's messages endpoint 409s, so its composer is read-only.
              disabled={task.status === "archived"}
              placeholder={
                task.status === "archived"
                  ? "This task is archived — reopen it to continue."
                  : needsInput
                    ? "Answer the manager, or send a new instruction…"
                    : "Message the manager…"
              }
              value={text}
              maxLength={TASK_MESSAGE_MAX}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // An IME's Enter accepts its candidate; it must not send the half-composed message.
                if (e.nativeEvent.isComposing) return;
                // Enter sends (chat convention); Shift+Enter is a newline.
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
            />
            <div className="row gap">
              <button
                type="button"
                className="btn primary"
                disabled={task.status === "archived" || text.trim() === "" || sending}
                onClick={send}
              >
                <SendHorizonal size={14} aria-hidden />
                {sending ? "Sending…" : "Send"}
              </button>
              <span className="muted small">Enter sends · Shift+Enter for a new line</span>
              {!connected && <span className="muted small">reconnecting…</span>}
            </div>
          </div>
        </div>
        <aside ref={detailsRef} className="task-side" aria-label="Task details">
          <div ref={detailsContentRef} className="task-side-content">
            <section>
              <h4>Runs</h4>
              {runs.length === 0 ? (
                <p className="muted small">No runs yet.</p>
              ) : (
                <ul className="task-run-list">
                  {runs.map((r) => (
                    <li key={r.id}>
                      <Link to={`/runs/${r.id}`}>
                        <StatusChip status={r.status} /> {r.name ?? r.flowName}
                      </Link>
                      <RunModelsLine run={r} />
                      {r.interventionHandler === "manager" && <span className="tag">handled by manager</span>}
                      {r.error && <div className="cell-error small" title={r.error}>{r.error}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section>
              <h4>Settings</h4>
              <dl className="task-facts small">
                <dt>Interventions</dt>
                <dd>{task.settings.interventions === "manager" ? "handled by the manager" : "you answer"}</dd>
                <dt>Merge mode</dt>
                <dd>{task.settings.merge}</dd>
                <dt>Auto-merge final PR</dt>
                <dd>{task.settings.autoMergeFinal ? "yes" : "no"}</dd>
                <dt>Max parallel runs</dt>
                <dd>{task.settings.maxParallelRuns}</dd>
              </dl>
              <TaskModelFacts task={task} onChanged={() => void detail.refetch()} />
            </section>
            <section>
              <h4>Repositories</h4>
              <ul className="task-repos small">
                {task.settings.repos.map((repo, i) => (
                  <RepoEntry
                    key={`${integrationKey(repo)} ${repo.localPath ?? ""}`}
                    task={task}
                    repo={repo}
                    first={i === 0}
                    gitea={gitea.data}
                    onTakeToGitHub={setHandoffOf}
                  />
                ))}
                {scratchRepo && (
                  <li>
                    <MaybeLink href={scratchUrl}>
                      <span className="mono">{scratchRepo.repo}</span>
                    </MaybeLink>
                    <div className="muted">scratch repository on Gitea</div>
                  </li>
                )}
              </ul>
            </section>
            {lastQuestion && (
              <section className="muted small">
                Last question: “{lastQuestion.text}”
              </section>
            )}
          </div>
        </aside>
      </div>
      {handoffOf !== null && handoffRepo && handoffPr && (
        <TakeToGitHub
          taskId={taskId}
          upstream={handoffOf}
          repo={handoffRepo.github}
          prNumber={handoffPr.number}
          gitea={gitea.data}
          onClose={() => setHandoffOf(null)}
        />
      )}
    </div>
  );
}

/**
 * Where the chat and the details pane stack (below 1024px), sizes the header and the details pane from the
 * heights the pieces actually have (see `stackedLayout`), so the composer stays whole and the log keeps a
 * usable height at any visible height. Side by side (1024px and up) neither gets an inline height: the
 * stylesheet alone lays the page out there.
 *
 * The header and the details pane are measured on inner wrappers that hold their content and are never
 * constrained. Their height tracks the content both ways: it grows when a section expands or a run arrives,
 * and shrinks again when it collapses, which a constrained box's `scrollHeight` cannot report (it is floored
 * at the box's own height). Observing the wrappers fires on a content change; observing the outer boxes
 * would not, since their size is the inline height. The composer is never constrained.
 */
function useStackedHeights(
  stacked: boolean,
  /** Whether the task view that holds the measured elements is rendered (a pending task shows a skeleton). */
  mounted: boolean,
  header: RefObject<HTMLElement | null>,
  headerContent: RefObject<HTMLElement | null>,
  composer: RefObject<HTMLElement | null>,
  details: RefObject<HTMLElement | null>,
  detailsContent: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!mounted) return;
    // The refs are populated by the time this runs: React assigns them before effects.
    const headerEl = header.current;
    const headerContentEl = headerContent.current;
    const composerEl = composer.current;
    const detailsEl = details.current;
    const detailsContentEl = detailsContent.current;
    if (!headerEl || !headerContentEl || !composerEl || !detailsEl || !detailsContentEl) return;
    if (!stacked || typeof ResizeObserver === "undefined") {
      headerEl.style.removeProperty("height");
      detailsEl.style.removeProperty("height");
      return;
    }
    // The natural height of a constrained box: its content wrapper's height plus the box's own vertical
    // padding and borders (global `box-sizing: border-box` makes the inline height include both).
    const naturalHeight = (el: HTMLElement, content: HTMLElement) => {
      const style = getComputedStyle(el);
      const chrome =
        parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) +
        parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      return content.offsetHeight + chrome;
    };
    const apply = () => {
      const view = headerEl.parentElement;
      const layout = stackedLayout({
        visible: view ? view.getBoundingClientRect().height : null,
        bar: 0,
        header: naturalHeight(headerEl, headerContentEl),
        composer: composerEl.offsetHeight,
        details: naturalHeight(detailsEl, detailsContentEl),
      });
      if (!layout) return;
      // The log takes what is left (`.task-log` is `flex: 1`): `layout.log` is the same number.
      headerEl.style.height = `${layout.header}px`;
      detailsEl.style.height = `${layout.details}px`;
    };
    apply();
    const observer = new ResizeObserver(apply);
    // The page itself resizes with the keyboard and rotation; the content wrappers, with a long title, a
    // draft or more runs. The composer is never constrained, so its own box tracks its content.
    for (const el of [headerContentEl, composerEl, detailsContentEl, headerEl.parentElement]) if (el) observer.observe(el);
    return () => {
      observer.disconnect();
      headerEl.style.removeProperty("height");
      detailsEl.style.removeProperty("height");
    };
    // `stacked` and `mounted` re-run the effect when the layout mode changes (a rotation or resize across
    // the breakpoint) and when the task view appears after loading; the previous run's cleanup undoes it.
  }, [stacked, mounted, header, headerContent, composer, details, detailsContent]);
}

  /**
 * Lays the page out in the visible height while a soft keyboard covers the bottom of the window and a task
 * is shown (see `visibleBox`): the height and, when the browser panned the view, the offset from the
 * layout's top. The stylesheet reads both as `--visible-height` and `--visible-top`; without them (no
 * keyboard, the browser resized the layout itself, or a pinch-zoomed reader) the page keeps its default
 * layout. The layout viewport's height is re-read on every event, since the browser may resize it
 * (a rotation, the keyboard under `interactive-widget=resizes-content`).
 */
function useVisibleHeight(): void {
  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    const apply = () => {
      const box = visibleBox(vv?.height, vv?.offsetTop, vv?.scale, window.innerHeight);
      if (box === null) {
        root.style.removeProperty("--visible-height");
        root.style.removeProperty("--visible-top");
      } else {
        root.style.setProperty("--visible-height", `${box.height}px`);
        // Null while the reader pinch-zoomed: the page keeps its top and does not follow the pan.
        root.style.setProperty("--visible-top", box.offsetTop === null ? "0px" : `${box.offsetTop}px`);
      }
    };
    apply();
    vv?.addEventListener("resize", apply);
    vv?.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    return () => {
      vv?.removeEventListener("resize", apply);
      vv?.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      root.style.removeProperty("--visible-height");
      root.style.removeProperty("--visible-top");
    };
  }, []);
}

export function TaskView() {
  const { id = "" } = useParams();
  return <TaskViewInner key={id} taskId={id} />;
}
