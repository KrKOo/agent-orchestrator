// CPUs and memory of a flow's sandbox: both optional, an unset one is the runner's default.
import type { FlowDefinition, SandboxSpec } from "@orch/protocol";

/**
 * `def` with the field set from the text of its number input; empty text removes the field. Both fields keep the
 * schema's key order, as in saved flows: the editor detects edits by comparing the JSON text.
 */
export function withSandboxResource(def: FlowDefinition, field: "cpus" | "memoryMb", text: string): FlowDefinition {
  const { cpus: oldCpus, memoryMb: oldMemoryMb, ...rest } = def.sandbox;
  const value = text.trim() === "" ? undefined : Number(text);
  const cpus = field === "cpus" ? value : oldCpus;
  const memoryMb = field === "memoryMb" ? value : oldMemoryMb;
  return {
    ...def,
    sandbox: { ...rest, ...(cpus === undefined ? {} : { cpus }), ...(memoryMb === undefined ? {} : { memoryMb }) },
  };
}

/** The resources as one readable line. */
export function sandboxResourcesText({ cpus, memoryMb }: Pick<SandboxSpec, "cpus" | "memoryMb">): string {
  if (cpus === undefined && memoryMb === undefined) return "the runner's default";
  return `${cpus === undefined ? "runner default CPUs" : `${cpus} CPUs`} · ${memoryMb === undefined ? "runner default" : `${memoryMb} MB`} memory`;
}
