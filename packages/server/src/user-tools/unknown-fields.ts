/**
 * Paths of the fields of `input` that parsing it to `output` dropped: zod strips keys a nested schema does not know, and
 * an agent should learn that a misspelled setting has no effect.
 */
export function unknownFields(input: unknown, output: unknown): string[] {
  const found: string[] = [];
  const visit = (from: unknown, to: unknown, path: string) => {
    // Values taken over as they are need no visit; anything else but two objects was replaced by the schema.
    if (from === to || from === null || to === null || typeof from !== "object" || typeof to !== "object") return;
    for (const [key, value] of Object.entries(from)) {
      if (value === undefined) continue;
      const at = path === "" ? key : `${path}.${key}`;
      if (Object.hasOwn(to, key)) visit(value, (to as Record<string, unknown>)[key], at);
      else found.push(`${at}: unknown field`);
    }
  };
  visit(input, output, "");
  return found;
}
