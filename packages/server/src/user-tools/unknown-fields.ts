type JsonSchema = Record<string, unknown>;

/** Resolves a local `$ref` of a JSON Schema; undefined when `node` is not a schema object. */
function resolveSchema(node: unknown, root: JsonSchema): JsonSchema | undefined {
  if (node === null || typeof node !== "object") return undefined;
  let current = node as JsonSchema;
  const seen = new Set<JsonSchema>();
  while (typeof current.$ref === "string" && current.$ref.startsWith("#/")) {
    if (seen.has(current)) return current;
    seen.add(current);
    let at: unknown = root;
    for (const part of current.$ref.slice(2).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (at === null || typeof at !== "object" || !Object.hasOwn(at, key)) return undefined;
      at = (at as Record<string, unknown>)[key];
    }
    if (at === null || typeof at !== "object") return undefined;
    current = at as JsonSchema;
  }
  return current;
}

/** Whether `value` satisfies the literal (`const`/`enum`) constraints of a property schema. */
function literalMatches(node: unknown, root: JsonSchema, value: unknown): boolean {
  const schema = resolveSchema(node, root);
  if (!schema) return true;
  if (Object.hasOwn(schema, "const")) return schema.const === value;
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => literalMatches(branch, root, value))) return false;
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some((branch) => literalMatches(branch, root, value))) return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((branch) => literalMatches(branch, root, value))) return false;
  return true;
}

/**
 * Whether a union branch applies to the parsed object `value`: its literal properties (such as a discriminated union's
 * `kind` or `type`) must all match the values the branch picked. Branches without literal properties always apply.
 */
function branchApplies(node: unknown, root: JsonSchema, value: unknown): boolean {
  const schema = resolveSchema(node, root);
  if (!schema) return true;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((branch) => branchApplies(branch, root, value))) return false;
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some((branch) => branchApplies(branch, root, value))) return false;
  if (Array.isArray(schema.allOf) && !schema.allOf.every((branch) => branchApplies(branch, root, value))) return false;
  const properties = schema.properties;
  if (properties === null || typeof properties !== "object" || value === null || typeof value !== "object" || Array.isArray(value)) return true;
  return Object.entries(properties as Record<string, unknown>).every(([key, prop]) => {
    const item = (value as Record<string, unknown>)[key];
    return !Object.hasOwn(value, key) || item === undefined || literalMatches(prop, root, item);
  });
}

/** The schema of `key` in a JSON Schema object, including union branches and the items of arrays. */
function propertySchema(node: unknown, root: JsonSchema, key: string, value: unknown): unknown {
  const schema = resolveSchema(node, root);
  if (!schema) return undefined;
  const properties = schema.properties;
  if (properties !== null && typeof properties === "object" && Object.hasOwn(properties, key)) {
    return (properties as Record<string, unknown>)[key];
  }
  for (const union of ["anyOf", "oneOf"]) {
    const branches = schema[union];
    if (!Array.isArray(branches)) continue;
    const matched = branches.filter((branch) => branchApplies(branch, root, value));
    for (const branch of matched.length > 0 ? matched : branches) {
      const child = propertySchema(branch, root, key, value);
      if (child !== undefined) return child;
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      const child = propertySchema(branch, root, key, value);
      if (child !== undefined) return child;
    }
  }
  if (Array.isArray(schema.prefixItems) && /^\d+$/.test(key)) return schema.prefixItems[Number(key)] ?? schema.items;
  if (Array.isArray(schema.type) ? schema.type.includes("array") : schema.type === "array") return schema.items;
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === "object") return schema.additionalProperties;
  if (schema.additionalProperties === true) return {};
  return undefined;
}

/**
 * Whether the input schema branch selected by `value` knows `key`, even when a transform dropped it from the parsed
 * output. Only branches compatible with the parsed value count, so a field of another branch is still unknown.
 */
function knownProperty(node: unknown, root: JsonSchema, key: string, value: unknown): boolean {
  const schema = resolveSchema(node, root);
  if (!schema) return false;
  const properties = schema.properties;
  if (properties !== null && typeof properties === "object" && Object.hasOwn(properties, key)) return true;
  for (const union of ["anyOf", "oneOf"]) {
    const branches = schema[union];
    if (!Array.isArray(branches)) continue;
    if (branches.some((branch) => branchApplies(branch, root, value) && knownProperty(branch, root, key, value))) return true;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.some((branch) => knownProperty(branch, root, key, value))) return true;
  return schema.additionalProperties === true || (schema.additionalProperties !== undefined && typeof schema.additionalProperties === "object");
}

/**
 * Paths of the fields of `input` that parsing it to `output` dropped: zod strips keys a nested schema does not know, and
 * an agent should learn that a misspelled setting has no effect. With `inputSchema`, keys it knows that a transform
 * intentionally omitted (for example blank optional notes) are not reported.
 */
export function unknownFields(input: unknown, output: unknown, inputSchema?: Record<string, unknown>): string[] {
  const found: string[] = [];
  const visit = (from: unknown, to: unknown, schema: unknown, path: string) => {
    // Values taken over as they are need no visit; anything else but two objects was replaced by the schema.
    if (from === to || from === null || to === null || typeof from !== "object" || typeof to !== "object") return;
    const resolved = inputSchema ? resolveSchema(schema, inputSchema) : undefined;
    for (const [key, value] of Object.entries(from)) {
      if (value === undefined) continue;
      const at = path === "" ? key : `${path}.${key}`;
      if (Object.hasOwn(to, key)) {
        const child = resolved ? propertySchema(resolved, inputSchema!, key, to) : undefined;
        visit(value, (to as Record<string, unknown>)[key], child, at);
      } else if (!resolved || !knownProperty(resolved, inputSchema!, key, to)) {
        found.push(`${at}: unknown field`);
      }
    }
  };
  visit(input, output, inputSchema, "");
  return found;
}
