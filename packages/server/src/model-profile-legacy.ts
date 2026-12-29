// Compatibility with profiles stored while model guidance was still a per-profile field (#158/#159).
import type { ModelProfileBody } from "@orch/protocol";

/** `profile` without the obsolete `modelGuidance` field; `changed` says whether one was present. */
export function stripProfileGuidance(profile: ModelProfileBody): { profile: ModelProfileBody; changed: boolean } {
  // Stored JSON can still have the field even though ModelProfileBody no longer declares it; a malformed stored
  // value (for example JSON `null`) is returned unchanged instead of throwing.
  const stored: unknown = profile;
  if (stored === null || typeof stored !== "object") return { profile, changed: false };
  if (!Object.hasOwn(stored, "modelGuidance")) return { profile, changed: false };
  const { modelGuidance: _obsolete, ...clean } = stored as ModelProfileBody & { modelGuidance?: unknown };
  return { profile: clean, changed: true };
}
