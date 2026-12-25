// `sandbox.resources` of the runner config: Kubernetes-style quantities, parsed here and nowhere else into the units
// the rest of the runner uses.
import { z } from "zod";

export interface Resources {
  cpus: number;
  memoryMb: number;
}

export interface SandboxResources {
  /** The squid pod of a kubernetes run; the docker egress container has no limits. */
  egress: Resources;
  /** Every run but managers and assistants, for the fields its flow leaves unset. */
  sandbox: Resources;
  /** Manager and assistant runs, for the fields their flow leaves unset. */
  manager: Resources;
}

export const DEFAULT_SANDBOX_RESOURCES: SandboxResources = {
  egress: { cpus: 0.25, memoryMb: 512 },
  sandbox: { cpus: 1, memoryMb: 2048 },
  manager: { cpus: 0.5, memoryMb: 1024 },
};

const MEMORY_UNITS: Record<string, number> = {
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

/** CPUs of `"250m"`, `"0.5"` or `2`; null unless it is a positive multiple of 1m, the finest step Kubernetes takes. */
export function parseCpu(value: string | number): number | null {
  const match = /^(\d+(?:\.\d+)?)(m?)$/.exec(String(value));
  if (!match) return null;
  const milli = match[2] ? Number(match[1]) : Number(match[1]) * 1000;
  const whole = Math.round(milli);
  // The tolerance only absorbs float noise such as 1.001 * 1000.
  return whole > 0 && Number.isSafeInteger(whole) && Math.abs(milli - whole) < 1e-6 ? whole / 1000 : null;
}

/**
 * MiB of `"512Mi"` or `"2Gi"`, rounded down to whole ones; null when that leaves nothing. The unit is required: a bare
 * number means bytes in Kubernetes, which nobody writes on purpose here.
 */
export function parseMemoryMb(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([KMGT]i|[kMGT])$/.exec(value);
  if (!match) return null;
  const mb = Math.floor((Number(match[1]) * MEMORY_UNITS[match[2]!]!) / 2 ** 20);
  return mb > 0 && Number.isSafeInteger(mb) ? mb : null;
}

const CpuQuantity = z.union([z.string(), z.number()], 'must be a CPU quantity such as 1, "0.5" or "250m"').transform((value, ctx) => {
  const cpus = parseCpu(value);
  if (cpus !== null) return cpus;
  ctx.addIssue({ code: "custom", message: `${JSON.stringify(value)} is not a CPU quantity above zero, such as 1, "0.5" or "250m"` });
  return z.NEVER;
});

const MemoryQuantity = z.string('must be a memory quantity such as "512Mi" or "2Gi"').transform((value, ctx) => {
  const memoryMb = parseMemoryMb(value);
  if (memoryMb !== null) return memoryMb;
  ctx.addIssue({ code: "custom", message: `${JSON.stringify(value)} is not a memory quantity of at least 1Mi, such as "512Mi" or "2Gi"` });
  return z.NEVER;
});

/** Strict: a misspelled or Kubernetes-shaped field (`limits`) must not silently leave the default in place. */
const resources = (defaults: Resources) =>
  z
    .strictObject({ cpu: CpuQuantity.default(defaults.cpus), memory: MemoryQuantity.default(defaults.memoryMb) })
    .prefault({})
    .transform(({ cpu, memory }): Resources => ({ cpus: cpu, memoryMb: memory }));

export const RawSandboxResources = z
  .strictObject({
    egress: resources(DEFAULT_SANDBOX_RESOURCES.egress),
    sandbox: resources(DEFAULT_SANDBOX_RESOURCES.sandbox),
    manager: resources(DEFAULT_SANDBOX_RESOURCES.manager),
  })
  .prefault({});
