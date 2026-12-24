// The step chain of a flow as a canvas (nodes, loop back-arrows, branch indents) and the resizable panel beside it.
// Shared by the flow editor and the read-only page of a built-in flow; it only edits through `onInsert`.
import {
  branchBlocks,
  conditionBranches,
  type FlowDefinition,
  loopRanges,
  type Step,
  type StepKind,
} from "@orch/protocol";
import {
  BaseEdge,
  Controls,
  type Edge,
  type EdgeProps,
  EdgeLabelRenderer,
  getStraightPath,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
} from "@xyflow/react";
import { ArrowLeftRight, Plus, Settings2, X } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { KIND_LABEL, conditionSubtitle, loopStopSubtitle } from "./StepPanel";
import { KindIcon } from "./icons";

/** The selected node: the flow settings, or a step by index. */
export type Selection = "inputs" | number | null;

interface ChainNodeData extends Record<string, unknown> {
  /** Step kind rendered as its lucide glyph; absent on the settings node, which has a static gear. */
  kind?: StepKind;
  /** Settings node only: renders the swap glyph (PR-checkout workspace) instead of the gear. */
  swap?: boolean;
  title: string;
  /** Step id shown as a badge; absent on the settings node. */
  stepId?: string;
  subtitle: string;
  errors: string[];
  selected: boolean;
  /** Loop step: rendered compact, with the handle its back-edge leaves from. */
  loop?: boolean;
  /** Condition branch this step sits in: a small tag in the node head. */
  branch?: "then" | "else";
}
type ChainNode = Node<ChainNodeData, "chain">;

interface InsertEdgeData extends Record<string, unknown> {
  /** Absent on a read-only canvas. */
  onInsert?: () => void;
}
type InsertEdge = Edge<InsertEdgeData, "insert">;

interface LoopEdgeData extends Record<string, unknown> {
  /** Horizontal distance of the arrow's vertical run from the nodes; outer loops get more. */
  offset: number;
}
type LoopEdge = Edge<LoopEdgeData, "loop">;

function ChainNodeView({ data }: NodeProps<ChainNode>) {
  return (
    <div className={`chain-node ${data.loop ? "loop" : ""} ${data.selected ? "selected" : ""} ${data.errors.length ? "invalid" : ""}`}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <span className="kind-icon">
        {data.kind ? (
          <KindIcon kind={data.kind} size={15} />
        ) : data.swap ? (
          <ArrowLeftRight size={15} aria-hidden />
        ) : (
          <Settings2 size={15} aria-hidden />
        )}
      </span>
      <div className="chain-node-text">
        <div className="chain-node-head">
          <span className="chain-node-title">{data.title}</span>
          {data.stepId !== undefined && (
            <span className="step-id" title="Step id">
              {data.stepId || "(no id)"}
            </span>
          )}
          {data.branch && (
            <span className="tag branch-tag" title={`Step of the ${data.branch} branch of the condition above`}>
              {data.branch}
            </span>
          )}
        </div>
        <div className="chain-node-sub">{data.subtitle}</div>
      </div>
      {data.errors.length > 0 && (
        <span className="badge-error" title={data.errors.join("\n")}>
          {data.errors.length}
        </span>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
      {/* Declared after the chain handles: edges without a handle id take the first one (top/bottom). */}
      <Handle type="target" id="loop-in" position={Position.Right} isConnectable={false} />
      {data.loop && <Handle type="source" id="loop-out" position={Position.Right} isConnectable={false} />}
    </div>
  );
}

function EndNodeView() {
  return (
    <div className="end-node">
      <Handle type="target" position={Position.Top} isConnectable={false} />
      end
    </div>
  );
}

function InsertEdgeView({ id, sourceX, sourceY, targetX, targetY, data }: EdgeProps<InsertEdge>) {
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });
  return (
    <>
      <BaseEdge id={id} path={path} />
      {data?.onInsert && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className="insert-btn nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            onClick={data.onInsert}
            title="Insert step here"
            aria-label="Insert step here"
          >
            <Plus size={14} aria-hidden />
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

/** Back-arrow of a loop: out of the loop node's right side, up beside the body, into the `to` step's right side. */
function LoopEdgeView({ id, sourceX, sourceY, targetX, targetY, data, markerEnd }: EdgeProps<LoopEdge>) {
  const x = Math.max(sourceX, targetX) + (data?.offset ?? 24);
  const r = 8;
  const path = [
    `M ${sourceX} ${sourceY}`,
    `L ${x - r} ${sourceY}`,
    `Q ${x} ${sourceY} ${x} ${sourceY - r}`,
    `L ${x} ${targetY + r}`,
    `Q ${x} ${targetY} ${x - r} ${targetY}`,
    `L ${targetX} ${targetY}`,
  ].join(" ");
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} className="loop-edge" />;
}

const nodeTypes = { chain: ChainNodeView, end: EndNodeView };
const edgeTypes = { insert: InsertEdgeView, loop: LoopEdgeView };

const NODE_WIDTH = 300;
const LOOP_NODE_WIDTH = 240;
const ROW = 110;
/** Horizontal spacing between nested loops' back-arrows. */
const LOOP_EDGE_STEP = 22;
/** Indent per branch nesting level: steps inside a condition's branch sit this far to the right. */
const BRANCH_INDENT = 70;

/**
 * Nesting height per loop step index: 1 for loops with no loop inside their body, else one more than the
 * tallest inner loop, so outer back-arrows run outside inner ones.
 */
function loopHeights(ranges: Map<number, number>): Map<number, number> {
  const heights = new Map<number, number>();
  for (const [end, start] of [...ranges].sort(([e1, s1], [e2, s2]) => e1 - s1 - (e2 - s2))) {
    let h = 1;
    for (const [e, s] of ranges) if (e !== end && start <= s && e < end) h = Math.max(h, (heights.get(e) ?? 0) + 1);
    heights.set(end, h);
  }
  return heights;
}

function stepSubtitle(step: Step, def: Pick<FlowDefinition, "steps">): string {
  switch (step.kind) {
    case "prompt":
      return step.prompt.split("\n")[0] || "(empty prompt)";
    case "skill":
      return step.skill || "(no skill chosen)";
    case "command":
      return step.command ? `/${step.command}` : "(no command chosen)";
    case "slash":
      return step.command ? `/${step.command} (headless)` : "(no command chosen)";
    case "shell":
      return step.command.split("\n")[0] || "(empty command)";
    case "git_snapshot":
      return step.since === "start" ? "diff since run start" : "diff since previous pass";
    case "git_commit":
      return `message from ${step.messageFrom || "?"}`;
    case "git_push":
      return "push run branch";
    case "github_pr":
    case "gitea_pr":
      return `title ${step.titleFrom || "?"} · body ${step.bodyFrom || "?"}`;
    case "intervention":
      return step.choices ? `choices: ${step.choices.map((c) => c.label || c.id).join(" / ")}` : step.message?.split("\n")[0] || "wait for user";
    case "github_comment":
      return `on ${step.target || "?"} · body ${step.bodyFrom || "?"}`;
    case "loop":
      return loopStopSubtitle(step.stop, step.maxIterations);
    case "condition":
      return conditionSubtitle(step, def);
  }
}

const stepKindLabel = (kind: StepKind): string => KIND_LABEL[kind];

/** The step chain below a flow settings node. Without `onInsert` it offers no way to add steps. */
export function FlowCanvas({
  def,
  settingsTitle,
  settingsSubtitle,
  swap = false,
  kindLabel = stepKindLabel,
  errorsByNode,
  selection,
  onSelect,
  onInsert,
}: {
  def: Pick<FlowDefinition, "steps">;
  settingsTitle: string;
  settingsSubtitle: string;
  /** The settings node shows the swap glyph (PR-checkout workspace) instead of the gear. */
  swap?: boolean;
  /** Must be stable across renders. */
  kindLabel?: (kind: StepKind) => string;
  errorsByNode?: Map<Selection, string[]>;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  /** Must be stable across renders. */
  onInsert?: (at: number) => void;
}) {
  const { nodes, edges } = useMemo(() => {
    // Branch nesting per step index: steps inside a condition's then/else block sit one level further
    // right; a step in two nested branches is indented twice. Innermost wins for the tag.
    const blocks = branchBlocks(conditionBranches(def));
    const nodes: Node[] = [
      {
        id: "inputs",
        type: "chain",
        position: { x: 0, y: 0 },
        style: { width: NODE_WIDTH },
        data: {
          swap,
          title: settingsTitle,
          subtitle: settingsSubtitle,
          errors: errorsByNode?.get("inputs") ?? [],
          selected: selection === "inputs",
        },
      } satisfies ChainNode,
      ...def.steps.map((step, idx): ChainNode => {
        const loop = step.kind === "loop";
        const condition = step.kind === "condition";
        const width = loop ? LOOP_NODE_WIDTH : NODE_WIDTH;
        const target = loop ? def.steps.find((s, i) => i < idx && s.id === step.to) : undefined;
        const depth = blocks.filter((b) => b.start <= idx && idx <= b.end).length;
        return {
          id: `step-${idx}`,
          type: "chain",
          position: {
            x: (NODE_WIDTH - width) / 2 + depth * BRANCH_INDENT,
            y: (idx + 1) * ROW,
          },
          style: { width },
          data: {
            kind: step.kind,
            title: loop ? `Repeat from ${target?.name || step.to || "?"}` : step.name || "(unnamed step)",
            stepId: step.id,
            subtitle: loop ? stepSubtitle(step, def) : `${kindLabel(step.kind)} · ${stepSubtitle(step, def)}`,
            errors: errorsByNode?.get(idx) ?? [],
            selected: selection === idx,
            loop,
            branch: condition ? undefined : blocks.findLast((b) => b.start <= idx && idx <= b.end)?.branch,
          },
        };
      }),
      {
        id: "end",
        type: "end",
        position: { x: NODE_WIDTH / 2 - 24, y: (def.steps.length + 1) * ROW },
        data: {},
        selectable: false,
      },
    ];
    const ids = nodes.map((n) => n.id);
    const edges: (InsertEdge | LoopEdge)[] = ids.slice(1).map((target, idx) => ({
      id: `e-${idx}`,
      source: ids[idx]!,
      target,
      type: "insert",
      data: { onInsert: onInsert && (() => onInsert(idx)) },
    }));
    const ranges = loopRanges(def);
    const heights = loopHeights(ranges);
    for (const [end, start] of ranges) {
      edges.push({
        id: `loop-${end}`,
        source: `step-${end}`,
        sourceHandle: "loop-out",
        target: `step-${start}`,
        targetHandle: "loop-in",
        type: "loop",
        markerEnd: { type: MarkerType.ArrowClosed, color: "var(--accent)", width: 16, height: 16 },
        data: { offset: LOOP_EDGE_STEP * heights.get(end)! },
      });
    }
    return { nodes, edges };
  }, [def, settingsTitle, settingsSubtitle, swap, kindLabel, errorsByNode, selection, onInsert]);

  return (
    <div className="canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesFocusable={false}
        fitView
        fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
        minZoom={0.3}
        maxZoom={1.5}
        panOnScroll
        proOptions={{ hideAttribution: true }}
        // The end node selects nothing new, but opens the drawer like every other node.
        onNodeClick={(_, node) =>
          onSelect(node.id === "inputs" ? "inputs" : node.id.startsWith("step-") ? Number(node.id.slice(5)) : selection)
        }
        onPaneClick={() => onSelect("inputs")}
      >
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </div>
  );
}

const PANEL_MIN = 320;
const PANEL_MAX = 720;
const PANEL_STEP = 24;
const PANEL_WIDTH_KEY = "orch.flowEditor.panelWidth";

function loadPanelWidth(): number {
  const stored = Number(localStorage.getItem(PANEL_WIDTH_KEY));
  return Number.isFinite(stored) && stored >= PANEL_MIN && stored <= PANEL_MAX ? stored : 440;
}

/** Drag and arrow-key resizing clamp into [PANEL_MIN, PANEL_MAX]. */
function clampPanelWidth(width: number): number {
  return Math.max(PANEL_MIN, Math.min(PANEL_MAX, width));
}

/**
 * The resizable panel right of the canvas. Below 1024px it is a drawer over the canvas, shown while `open`; wide
 * screens always show it.
 */
export function FlowSidePanel({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const [width, setWidth] = useState(loadPanelWidth);

  // Remember the width across visits.
  useEffect(() => {
    localStorage.setItem(PANEL_WIDTH_KEY, String(width));
  }, [width]);

  // Escape closes the drawer without leaving the page.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Skip when a dialog already handled it: Modal's Escape fires on the dialog element (this window
      // listener is the fallback that would otherwise close the drawer too).
      if (e.target instanceof Element && e.target.closest(".modal")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    const onMove = (ev: PointerEvent) => {
      ev.preventDefault();
      setWidth(clampPanelWidth(startWidth + startX - ev.clientX));
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
  };

  const onResizeKey = (e: ReactKeyboardEvent) => {
    const step = e.key === "ArrowLeft" ? PANEL_STEP : e.key === "ArrowRight" ? -PANEL_STEP : 0;
    if (!step) return;
    e.preventDefault();
    setWidth(clampPanelWidth(width + step));
  };

  return (
    <>
      {open && <button type="button" className="flow-drawer-backdrop open" aria-label="Close settings panel" onClick={onClose} />}
      <aside className={`side-panel${open ? " panel-open" : ""}`} style={{ width }}>
        <button
          type="button"
          className="panel-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize panel"
          aria-valuenow={width}
          aria-valuemin={PANEL_MIN}
          aria-valuemax={PANEL_MAX}
          onPointerDown={startDrag}
          onKeyDown={onResizeKey}
        />
        {/* Drawer close: below 1024px the panel overlays the canvas; on wide screens it is display:none. */}
        <button type="button" className="icon-btn panel-close" aria-label="Close settings panel" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
        {children}
      </aside>
    </>
  );
}
