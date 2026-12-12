/** Native response schema; host validation retains the complete original constraints. */
export function nativeCompetitionSchema(value: object): Record<string, unknown> {
  const source = value as Record<string, unknown>;
  const schema: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) {
    // https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas
    if (key === "uniqueItems" || key === "const") continue;
    if (key === "properties" || key === "$defs") {
      schema[key] = Object.fromEntries(Object.entries(child as Record<string, object>).map(([name, field]) => [name, nativeCompetitionSchema(field)]));
    } else if (key === "oneOf" || key === "anyOf") schema.anyOf = (child as object[]).map(nativeCompetitionSchema);
    else if (key === "items") schema.items = nativeCompetitionSchema(child as object);
    else schema[key] = child;
  }
  // Native strict schemas require an explicit primitive type on discriminants.
  // A singleton enum is exactly equivalent to the original literal constraint.
  if ("const" in source) schema.enum = [source.const];
  if (schema.type === undefined && Array.isArray(schema.enum)) {
    const types = [...new Set(schema.enum.map(item => item === null ? "null" : typeof item))];
    if (!types.length || types.some(type => !["string", "number", "boolean", "null"].includes(type))) throw new Error("Puzzler native enums must contain JSON primitives");
    schema.type = types.length === 1 ? types[0] : types;
  }
  return schema;
}
