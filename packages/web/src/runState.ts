// Pure reducer turning a run's event log into the view model rendered by RunView.
import { TERMINAL_STATUSES, type Finding, type HarnessModels, type InterventionChoice, type InterventionSession, type PushedHead, type RunEvent, type RunStatus, type StepInputField, type StepStatus, type SubagentBlock, type WorkspaceInfo } from "@orch/protocol";

export interface ToolCallView {
  toolCallId: string;
  title: string;
  name?: string;
  kind?: string;
  status?: string;
  content: unknown[];
  locations: { path: string; line?: number | null }[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanEntryView {
  content: string;
  priority?: string;
  status: string;
}

export type TranscriptItem =
  | { kind: "assistant"; text: string }
  | { kind: "thought"; text: string }
  | { kind: "user"; text: string }
  | { kind: "tool"; toolCallId: string }
  | { kind: "plan"; entries: PlanEntryView[] }
  | { kind: "iteration"; n: number }
  /** A mid-run model switch (`run.models`); `restart`: in effect from the harness's next agent turn. */
  | { kind: "models"; models: HarnessModels; applied: "live" | "restart" }
  | { kind: "other"; update: { sessionUpdate: string; [k: string]: unknown } };

/** A transcript the UI renders the same way for a step's main thread and for each of its subagents. */
export interface TranscriptSource {
  items: TranscriptItem[];
  toolCalls: Record<string, ToolCallView>;
}

export interface SubagentView extends TranscriptSource {
  agentId: string;
  agent: string;
  task: string;
  model: string | null;
  /**
   * `task` tool calls (main thread or another subagent) still running when this agent started: links an agent
   * whose name matches no call (omp generates names for unnamed tasks) when exactly one was running.
   */
  openTaskCalls: string[];
}

/** What a step was given in one pass, as the runner reported it (`step.input`). */
export interface StepInputView {
  /** Pass number, as in the transcript's iteration dividers; 1 when no enclosing loop had repeated. */
  iteration: number;
  /** Attempt of the run (`RunViewState.attempt`) that reported it. */
  attempt: number;
  fields: StepInputField[];
}

export interface StepView extends TranscriptSource {
  status: StepStatus;
  /**
   * Reported inputs, one per pass that ran the step, oldest first, all of one attempt: the latest that ran the step.
   * A step before a retry's cursor keeps those of the earlier attempt, like its output, until it runs again.
   */
  inputs: StepInputView[];
  /** Pass the step last started in. */
  iteration: number;
  /** Whether the last entry of `inputs` belongs to the pass `status` is about (not to an earlier one). */
  inputCurrent: boolean;
  /** Message of this pass's gate request: all a run from before `step.input` has of the text a gate showed. */
  gateMessage?: string;
  output?: string;
  structured?: unknown;
  error?: string;
  subagents: SubagentView[];
}

export interface PermissionView {
  requestId: string;
  stepId?: string;
  toolCall: unknown;
  options: { optionId: string; name: string; kind: string }[];
  resolved: boolean;
}

export interface ElicitationView {
  requestId: string;
  stepId?: string;
  message: string;
  requestedSchema: unknown;
  resolved: boolean;
}

export interface InterventionView {
  requestId: string;
  stepId?: string;
  message: string;
  /** Sessions the user can chat with and their latest results. */
  sessions: InterventionSession[];
  /** Preselected session id. */
  session?: string;
  /** Why the last chat turn failed. */
  error?: string;
  /** Set on gates with choices: one button per option replaces "Continue" while the request is open. */
  choices?: InterventionChoice[];
  /** Set on `ask` loop gates that can still repeat: repeat from `toStepId`, starting iteration `iteration` of `maxIterations`. */
  repeat?: { toStepId: string; iteration: number; maxIterations: number };
  /** Set on gates with choices: the id the user picked on `continue`. */
  choice?: string;
  resolved: boolean;
}

export interface LogLine {
  seq: number;
  stepId?: string;
  stream: "stdout" | "stderr";
  text: string;
}

export interface RunViewState {
  lastSeq: number;
  /** 1, plus one per retry. */
  attempt: number;
  status?: RunStatus;
  /** Run name from the first `run.name` event (agent-generated naming); later ones are ignored, like the server. */
  name?: string;
  error?: string;
  workspace?: WorkspaceInfo;
  /** Last push of the run's own branch; a retry keeps it, since the branch is still on the remote. */
  pushedHead?: PushedHead;
  currentStepId?: string;
  steps: Record<string, StepView>;
  /** Step ids in the order their first event arrived (the run's execution order). */
  stepOrder: string[];
  findings: (Finding & { stepId?: string })[];
  permissions: PermissionView[];
  elicitations: ElicitationView[];
  interventions: InterventionView[];
  /** Per-loop current/max iteration, kept by `loop.repeat` and cleared when a retry rewinds past the loop. */
  loops: Record<string, { iteration: number; maxIterations: number }>;
  logs: LogLine[];
}

export const initialRunViewState: RunViewState = {
  lastSeq: 0,
  attempt: 1,
  steps: {},
  stepOrder: [],
  findings: [],
  permissions: [],
  elicitations: [],
  interventions: [],
  loops: {},
  logs: [],
};

const NO_STEP = "";

export const emptyStep: StepView = { status: "pending", items: [], toolCalls: {}, subagents: [], inputs: [], iteration: 1, inputCurrent: false };

/** Text of an ACP `ContentBlock` (non-text blocks render as a short placeholder). */
export function contentText(block: unknown): string {
  if (!block || typeof block !== "object") return "";
  const b = block as { type?: string; text?: string; uri?: string; resource?: { uri?: string; text?: string } };
  if (b.type === "text") return b.text ?? "";
  if (b.type === "resource_link") return `[${b.uri ?? "resource"}]`;
  if (b.type === "resource") return b.resource?.text ?? `[${b.resource?.uri ?? "resource"}]`;
  return `[${b.type ?? "content"}]`;
}

/** Transcript line of a model switch: every role's model, main and small first. */
export function modelsSwitchText(models: HarnessModels, applied: "live" | "restart"): string {
  const roles = [
    `default → ${models.model}`,
    `smol → ${models.smolModel ?? models.model}`,
    ...Object.entries(models.modelRoles ?? {}).map(([role, model]) => `${role} → ${model}`),
  ];
  return `Models switched: ${roles.join(", ")}${applied === "restart" ? "; applies from the next agent turn" : ""}`;
}

/** Fields of ACP `tool_call` / `tool_call_update` (all but the id optional and nullable on updates). */
interface AcpToolCallFields {
  sessionUpdate: string;
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: string | null;
  status?: string | null;
  content?: unknown[] | null;
  locations?: ToolCallView["locations"] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  [k: string]: unknown;
}

function applyUpdate(step: StepView, update: { sessionUpdate: string; [k: string]: unknown }): StepView {
  const items = step.items;
  const last = items[items.length - 1];
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk": {
      const kind =
        update.sessionUpdate === "agent_message_chunk"
          ? "assistant"
          : update.sessionUpdate === "agent_thought_chunk"
            ? "thought"
            : "user";
      const text = contentText(update.content);
      if (last && last.kind === kind) {
        return { ...step, items: [...items.slice(0, -1), { kind, text: last.text + text }] };
      }
      return { ...step, items: [...items, { kind, text }] };
    }
    case "tool_call":
    case "tool_call_update": {
      const u = update as AcpToolCallFields;
      const prev = step.toolCalls[u.toolCallId];
      const next: ToolCallView = {
        toolCallId: u.toolCallId,
        title: u.title ?? prev?.title ?? u.toolCallId,
        name: u.name ?? prev?.name,
        kind: u.kind ?? prev?.kind,
        status: u.status ?? prev?.status,
        content: u.content ?? prev?.content ?? [],
        locations: u.locations ?? prev?.locations ?? [],
        rawInput: "rawInput" in u ? u.rawInput : prev?.rawInput,
        rawOutput: "rawOutput" in u ? u.rawOutput : prev?.rawOutput,
      };
      const toolCalls = { ...step.toolCalls, [u.toolCallId]: next };
      return prev
        ? { ...step, toolCalls }
        : { ...step, toolCalls, items: [...items, { kind: "tool", toolCallId: u.toolCallId }] };
    }
    case "plan": {
      // Each plan update is the complete plan: replace the step's plan in place.
      const entries = (update.entries as PlanEntryView[] | undefined) ?? [];
      const idx = items.findIndex((i) => i.kind === "plan");
      if (idx < 0) return { ...step, items: [...items, { kind: "plan", entries }] };
      const copy = items.slice();
      copy[idx] = { kind: "plan", entries };
      return { ...step, items: copy };
    }
    default:
      return { ...step, items: [...items, { kind: "other", update }] };
  }
}

/** omp's subagent tool: its ACP `tool_call` carries `name: "task"`, and a subagent's own call the same name. */
export function isTaskCall(call: ToolCallView): boolean {
  return call.name === "task";
}

function newSubagent(step: StepView, started: Pick<SubagentView, "agentId" | "agent" | "task" | "model">): SubagentView {
  const openTaskCalls = [step, ...step.subagents].flatMap((src) =>
    Object.values(src.toolCalls)
      .filter((c) => isTaskCall(c) && (c.status === undefined || c.status === "pending" || c.status === "in_progress"))
      .map((c) => c.toolCallId),
  );
  return { ...started, items: [], toolCalls: {}, openTaskCalls };
}

/**
 * Folds one transcript message into a subagent's view, shaped like the main thread's: text and thinking
 * blocks become (merged) message items, a tool call a `tool` item whose result arrives by `toolCallId`.
 * Results stored before the id was tailed answer the oldest unanswered call instead (omp runs a turn's
 * calls and writes their results in call order).
 */
export function applySubagentMessage(agent: SubagentView, msg: { role: "user" | "assistant" | "toolResult"; blocks: SubagentBlock[] }): SubagentView {
  const items = agent.items.slice();
  const toolCalls = { ...agent.toolCalls };
  const pushText = (kind: "assistant" | "thought" | "user", text: string) => {
    if (!text) return;
    const last = items[items.length - 1];
    if (last && last.kind === kind) items[items.length - 1] = { kind, text: `${last.text}\n\n${text}` };
    else items.push({ kind, text });
  };
  // One result message answers one call; its blocks are the parts of that result.
  const results = new Map<string | undefined, { texts: string[]; isError: boolean }>();
  for (const b of msg.blocks) {
    switch (b.type) {
      case "text":
        pushText(msg.role === "user" ? "user" : "assistant", b.text);
        break;
      case "thinking":
        pushText("thought", b.text);
        break;
      case "toolCall":
        if (!toolCalls[b.id]) items.push({ kind: "tool", toolCallId: b.id });
        toolCalls[b.id] = {
          toolCallId: b.id,
          title: b.intent ?? b.name,
          name: b.name,
          kind: b.name,
          status: "in_progress",
          content: [],
          locations: [],
          rawInput: b.arguments,
        };
        break;
      case "toolResult": {
        const r = results.get(b.toolCallId) ?? { texts: [], isError: false };
        r.texts.push(b.text);
        r.isError ||= b.isError === true;
        results.set(b.toolCallId, r);
        break;
      }
    }
  }
  // Runners before results carried a call id sent an empty result as no blocks: it still answers a call.
  if (msg.role === "toolResult" && results.size === 0) results.set(undefined, { texts: [], isError: false });
  for (const [id, r] of results) {
    const target =
      id ??
      items.find((i): i is { kind: "tool"; toolCallId: string } => i.kind === "tool" && toolCalls[i.toolCallId]?.status === "in_progress")?.toolCallId;
    const text = r.texts.filter(Boolean).join("\n");
    const answered = {
      status: r.isError ? "failed" : "completed",
      content: text ? [{ type: "content", content: { type: "text", text } }] : [],
    };
    const call = target !== undefined ? toolCalls[target] : undefined;
    if (call) {
      toolCalls[call.toolCallId] = { ...call, ...answered };
    } else {
      // A result whose call we never saw still shows, as a call of its own.
      const orphan = target ?? `result-${items.length}`;
      items.push({ kind: "tool", toolCallId: orphan });
      toolCalls[orphan] = { toolCallId: orphan, title: "Tool result", locations: [], ...answered };
    }
  }
  return { ...agent, items, toolCalls };
}

export interface SubagentLinks {
  /** Agents each `task` call spawned, keyed by the call's id (main-thread and subagent calls alike). */
  byToolCall: Map<string, SubagentView[]>;
  /** The `task` call that spawned each linked agent, keyed by agentId. */
  parentCall: Map<string, ToolCallView>;
  /** Agents no call could be matched to. */
  unlinked: SubagentView[];
}

/** Agent names a `task` call asked for (`rawInput.tasks[].name`; omp names the agent's transcript after it). */
function taskNames(call: ToolCallView): string[] {
  const tasks = (call.rawInput as { tasks?: unknown } | null | undefined)?.tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((t) => {
    const name = (t as { name?: unknown } | null)?.name;
    return typeof name === "string" && name ? [name] : [];
  });
}

/**
 * Matches each subagent of a step to the `task` call that spawned it, from the main thread down through
 * subagents' own `task` calls (nested agents). Calls are visited in transcript order, the main thread
 * first; each requested name claims the first unclaimed agent (in start order) with that id, exactly,
 * else case-insensitively (omp only requires names to be unique per call, case-insensitively). An agent
 * left over is linked to the one `task` call that was running when it started, if there was exactly one
 * once calls that are ancestors of another running call are set aside: omp keeps a `task` call running
 * until its agents finish, so an agent spawned by a nested call also sees every call above it running.
 */
export function linkSubagents(step: StepView): SubagentLinks {
  const pool = step.subagents;
  const byToolCall = new Map<string, SubagentView[]>();
  const parentCall = new Map<string, ToolCallView>();
  const taskCalls = new Map<string, ToolCallView>();
  const queue: (StepView | SubagentView)[] = [step];
  /** The agent whose transcript holds each `task` call; absent for the main thread's. */
  const owner = new Map<string, string>();
  const claim = (agent: SubagentView, call: ToolCallView) => {
    parentCall.set(agent.agentId, call);
    byToolCall.set(call.toolCallId, [...(byToolCall.get(call.toolCallId) ?? []), agent]);
    queue.push(agent);
  };
  const free = (a: SubagentView) => !parentCall.has(a.agentId);
  const drain = () => {
    for (let src = queue.shift(); src; src = queue.shift()) {
      for (const item of src.items) {
        const call = item.kind === "tool" ? src.toolCalls[item.toolCallId] : undefined;
        if (!call || !isTaskCall(call)) continue;
        taskCalls.set(call.toolCallId, call);
        if (src !== step) owner.set(call.toolCallId, (src as SubagentView).agentId);
        for (const name of taskNames(call)) {
          const lower = name.toLowerCase();
          const agent = pool.find((a) => free(a) && a.agentId === name) ?? pool.find((a) => free(a) && a.agentId.toLowerCase() === lower);
          if (agent) claim(agent, call);
        }
      }
    }
  };
  /** Whether `callId` spawned (through any depth of agents) the agent that made call `of`. */
  const isAncestor = (callId: string, of: string) => {
    for (let agentId = owner.get(of); agentId !== undefined; ) {
      const parent = parentCall.get(agentId);
      if (!parent) return false;
      if (parent.toolCallId === callId) return true;
      agentId = owner.get(parent.toolCallId);
    }
    return false;
  };
  const spawner = (a: SubagentView) => {
    const open = a.openTaskCalls.filter((c) => !a.openTaskCalls.some((d) => d !== c && isAncestor(c, d)));
    return open.length === 1 ? taskCalls.get(open[0]!) : undefined;
  };
  drain();
  for (;;) {
    const agent = pool.find((a) => free(a) && spawner(a));
    if (!agent) break;
    claim(agent, spawner(agent)!);
    drain();
  }
  return { byToolCall, parentCall, unlinked: pool.filter(free) };
}

export type GroupedItem = TranscriptItem | { kind: "toolGroup"; toolCallIds: string[] };

/** Consecutive finished tool calls fold into one row from this many on. */
export const TOOL_GROUP_MIN = 3;

/**
 * `items` with each run of at least `TOOL_GROUP_MIN` consecutive completed tool calls folded into one
 * `toolGroup`. Running and failed calls, and `pinned` ones (calls with subagents), always stay visible.
 */
export function groupToolRuns(items: TranscriptItem[], toolCalls: Record<string, ToolCallView>, pinned: ReadonlySet<string>): GroupedItem[] {
  const out: GroupedItem[] = [];
  let run: { kind: "tool"; toolCallId: string }[] = [];
  const flush = () => {
    if (run.length >= TOOL_GROUP_MIN) out.push({ kind: "toolGroup", toolCallIds: run.map((i) => i.toolCallId) });
    else out.push(...run);
    run = [];
  };
  for (const item of items) {
    if (item.kind === "tool" && toolCalls[item.toolCallId]?.status === "completed" && !pinned.has(item.toolCallId)) {
      run.push(item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

function withStep(state: RunViewState, stepId: string | undefined, fn: (s: StepView) => StepView): RunViewState {
  const key = stepId ?? NO_STEP;
  const known = key in state.steps;
  return {
    ...state,
    steps: { ...state.steps, [key]: fn(state.steps[key] ?? emptyStep) },
    stepOrder: known || key === NO_STEP ? state.stepOrder : [...state.stepOrder, key],
  };
}

/**
 * Drops the pass-scoped result of a step; its transcript and the inputs of earlier passes of `attempt` stay. Those of
 * an earlier attempt go: the loop counters restart with a retry, so they would read as passes of this one.
 */
function resetPass(st: StepView, status: StepStatus, attempt: number): StepView {
  const inputs = st.inputs.filter((i) => i.attempt === attempt);
  return { ...st, status, inputs, output: undefined, structured: undefined, error: undefined, inputCurrent: false, gateMessage: undefined };
}

/**
 * The message a gate showed, for a step whose input was not reported (a run from before `step.input`). Undefined once
 * a retry or a loop repeat reset the step: that message belongs to an earlier pass.
 */
export function unreportedGateMessage(step: StepView): string | undefined {
  return step.inputs.length === 0 ? step.gateMessage || undefined : undefined;
}

/**
 * Marks every open request resolved. A run that ends while one waits (cancel, runner lost) emits no
 * per-request *_resolved event, and the runner drops answers to it, so it must not stay answerable,
 * least of all into the next retry's attempt.
 */
function settleRequests(state: RunViewState): RunViewState {
  const settle = <T extends { resolved: boolean }>(list: T[]): T[] =>
    list.some((r) => !r.resolved) ? list.map((r) => (r.resolved ? r : { ...r, resolved: true })) : list;
  return {
    ...state,
    permissions: settle(state.permissions),
    elicitations: settle(state.elicitations),
    interventions: settle(state.interventions),
  };
}

/** A retry reset `fromStepId` and every step after it to pending. */
function resetFrom(state: RunViewState, fromStepId: string): RunViewState {
  const idx = state.stepOrder.indexOf(fromStepId);
  if (idx < 0) return state;
  const steps = { ...state.steps };
  // `state.attempt` is the new attempt already, so the inputs go too: templates are resolved again.
  for (const id of state.stepOrder.slice(idx)) steps[id] = resetPass(steps[id]!, "pending", state.attempt);
  return { ...state, steps };
}

/**
 * Drops the loop counters of loops at or after the retry cursor. We don't know the definition here,
 * so we can't tell a loop from the body it contains — clearing every counter recorded after the
 * cursor start errs toward restarting them, which matches the runner (counters restart on retry).
 */
function resetLoopsFrom(state: RunViewState, fromStepId: string): RunViewState["loops"] {
  const idx = state.stepOrder.indexOf(fromStepId);
  const loops: RunViewState["loops"] = {};
  for (const [id, c] of Object.entries(state.loops)) {
    const stepIdx = state.stepOrder.indexOf(id);
    if (stepIdx >= 0 && idx >= 0 && stepIdx < idx) loops[id] = c;
  }
  return loops;
}

export function applyRunEvent(state: RunViewState, ev: RunEvent): RunViewState {
  if (ev.seq <= state.lastSeq) return state;
  const s: RunViewState = { ...state, lastSeq: ev.seq };
  switch (ev.type) {
    case "run.status": {
      const terminal = TERMINAL_STATUSES.includes(ev.payload.status);
      // A retried run re-enters a non-terminal status: the previous attempt's error no longer applies.
      const error = terminal ? (ev.payload.error ?? s.error) : undefined;
      const from = ev.payload.resumeFromStepId;
      // Retry rewinds loop steps too (the runner restarts their counters), so drop the stale badges.
      const loops = from === undefined ? s.loops : resetLoopsFrom(s, from);
      const base = terminal ? settleRequests(s) : s;
      return {
        ...(from === undefined ? base : resetFrom({ ...base, attempt: base.attempt + 1 }, from)),
        loops,
        status: ev.payload.status,
        error,
        workspace: ev.payload.workspace ?? s.workspace,
      };
    }
    case "step.started": {
      // The event only counts loops around the step. A loop step's own passes are counted by its `loop.repeat`s,
      // which a retry and an outer repeat clear.
      const own = ev.stepId === undefined ? undefined : s.loops[ev.stepId]?.iteration;
      const iteration = own ?? ev.payload.iteration;
      return withStep({ ...s, currentStepId: ev.stepId }, ev.stepId, (st) => ({
        ...resetPass(st, "running", s.attempt),
        iteration: iteration ?? 1,
        // Iteration ≥2: the step re-runs inside a loop body; the divider marks each pass in its transcript.
        items: ev.payload.iteration === undefined ? st.items : [...st.items, { kind: "iteration", n: ev.payload.iteration }],
      }));
    }
    case "step.input":
      return withStep(s, ev.stepId, (st) => ({
        ...st,
        inputs: [...(st.inputCurrent ? st.inputs.slice(0, -1) : st.inputs), { iteration: st.iteration, attempt: s.attempt, fields: ev.payload.fields }],
        inputCurrent: true,
      }));
    case "run.name":
      return { ...s, name: s.name ?? ev.payload.name };
    case "run.models":
      return withStep(s, ev.stepId, (st) => ({ ...st, items: [...st.items, { kind: "models", ...ev.payload }] }));
    case "step.finished":
      return withStep(s, ev.stepId, (st) => ({
        ...st,
        status: ev.payload.status,
        output: ev.payload.output,
        structured: ev.payload.structured,
        error: ev.payload.error,
      }));
    case "loop.repeat": {
      // The body steps repeat: back to pending for their next pass, transcripts kept (one per step).
      // The loop step itself keeps its finished state; RunView shows its `iteration/max` badge.
      // Loops nested in the body restart their count (as the runner does), so their badges go too.
      const loopStepId = ev.stepId ?? "";
      const steps = { ...s.steps };
      const loops = { ...s.loops };
      for (const id of ev.payload.stepIds) {
        const st = steps[id];
        if (st) steps[id] = resetPass(st, "pending", s.attempt);
        delete loops[id];
      }
      loops[loopStepId] = { iteration: ev.payload.iteration, maxIterations: ev.payload.maxIterations };
      return { ...s, steps, loops };
    }
    case "acp.update":
      return withStep(s, ev.stepId, (st) => applyUpdate(st, ev.payload.update));
    case "acp.permission_request":
      return {
        ...s,
        permissions: [...s.permissions, { ...ev.payload, stepId: ev.stepId, resolved: false }],
      };
    case "acp.permission_resolved":
      return {
        ...s,
        permissions: s.permissions.map((p) => (p.requestId === ev.payload.requestId ? { ...p, resolved: true } : p)),
      };
    case "acp.elicitation_request":
      return {
        ...s,
        elicitations: [...s.elicitations, { ...ev.payload, stepId: ev.stepId, resolved: false }],
      };
    case "acp.elicitation_resolved":
      return {
        ...s,
        elicitations: s.elicitations.map((e) => (e.requestId === ev.payload.requestId ? { ...e, resolved: true } : e)),
      };
    case "intervention.request":
      return {
        ...(ev.stepId === undefined ? s : withStep(s, ev.stepId, (st) => ({ ...st, gateMessage: ev.payload.message }))),
        interventions: [...s.interventions, { ...ev.payload, stepId: ev.stepId, resolved: false }],
      };
    case "intervention.resolved":
      return {
        ...s,
        interventions: s.interventions.map((i) =>
          i.requestId === ev.payload.requestId ? { ...i, resolved: true, choice: ev.payload.choice } : i,
        ),
      };
    case "sandbox.log":
      return { ...s, logs: [...s.logs, { seq: ev.seq, stepId: ev.stepId, ...ev.payload }] };
    case "finding":
      return { ...s, findings: [...s.findings, { ...ev.payload, stepId: ev.stepId }] };
    case "subagent.started":
      return withStep(s, ev.stepId, (st) => {
        const existing = st.subagents.find((a) => a.agentId === ev.payload.agentId);
        if (existing) {
          return { ...st, subagents: st.subagents.map((a) => (a === existing ? { ...a, ...ev.payload } : a)) };
        }
        return { ...st, subagents: [...st.subagents, newSubagent(st, ev.payload)] };
      });
    case "subagent.message":
      return withStep(s, ev.stepId, (st) => {
        const existing = st.subagents.find((a) => a.agentId === ev.payload.agentId);
        if (!existing) {
          const { agentId } = ev.payload;
          const placeholder = newSubagent(st, { agentId, agent: agentId, task: "", model: null });
          return { ...st, subagents: [...st.subagents, applySubagentMessage(placeholder, ev.payload)] };
        }
        return {
          ...st,
          subagents: st.subagents.map((a) => (a === existing ? applySubagentMessage(a, ev.payload) : a)),
        };
      });
    // Manager-run turns are projected into the task chat (server-side), not into a run view.
    case "manager.reply":
    case "manager.consumed":
      return s;
    case "run.pushed":
      return { ...s, pushedHead: ev.payload };
  }
}

export function applyRunEvents(state: RunViewState, events: RunEvent[]): RunViewState {
  // Logs are independent of other state, so a batch (e.g. a replayed backlog with thousands of
  // shell output chunks) appends them in one copy instead of re-copying the array per line.
  const logs: LogLine[] = [];
  let next = state;
  for (const ev of events) {
    if (ev.seq <= next.lastSeq) continue;
    if (ev.type === "sandbox.log") {
      logs.push({ seq: ev.seq, stepId: ev.stepId, ...ev.payload });
      next = { ...next, lastSeq: ev.seq };
    } else {
      next = applyRunEvent(next, ev);
    }
  }
  return logs.length > 0 ? { ...next, logs: next.logs.concat(logs) } : next;
}
