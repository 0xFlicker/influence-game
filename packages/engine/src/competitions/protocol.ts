import { canonicalDigest, digestSchema, idSchema, objectSchema, validateValue, type Digest } from "./schemas";
export const operations = ["initialize", "next", "propose", "replay", "observe", "compose_context", "present", "result"] as const;
export type Operation = typeof operations[number];
export type BundleRole = "rules" | "context" | "presentation";
export interface RuntimeOperation { inputSchema: object; outputSchema: object; run(input: unknown): unknown | Promise<unknown> }
export interface RuntimeModule { role: BundleRole; operations: Partial<Record<Operation, RuntimeOperation>> }
export interface OperationContract { inputSchema: object; outputSchema: object }
export type OperationContracts = Record<Operation, OperationContract>;
export interface RequestEnvelope { protocolVersion: 1; requestId: string; packageDigest: Digest; inputDigest: Digest; operation: Operation; body: unknown }
export type RuntimeErrorCode = "invalid_action" | "invalid_query" | "package_defect";
export interface RuntimeError { code: RuntimeErrorCode; message: string }
export type ResponseEnvelope = { protocolVersion: 1; requestId: string; packageDigest: Digest; inputDigest: Digest } & (
  { ok: true; outputDigest: Digest; output: unknown } | { ok: false; error: RuntimeError }
);
export class CompetitionRuntimeError extends Error {
  constructor(public readonly code: RuntimeErrorCode, message: string) { super(message); this.name = "CompetitionRuntimeError"; }
}
export function roleForOperation(operation: Operation): BundleRole {
  return operation === "compose_context" ? "context" : operation === "present" ? "presentation" : "rules";
}
export function requestSchema(operation: Operation, contract: OperationContract): object {
  return objectSchema({ protocolVersion: { const: 1 }, requestId: idSchema, packageDigest: digestSchema,
    inputDigest: digestSchema, operation: { const: operation }, body: contract.inputSchema });
}
export function responseSchema(contract: OperationContract): object {
  const common = { protocolVersion: { const: 1 }, requestId: idSchema, packageDigest: digestSchema, inputDigest: digestSchema };
  return { oneOf: [objectSchema({ ...common, ok: { const: true }, outputDigest: digestSchema, output: contract.outputSchema }),
    objectSchema({ ...common, ok: { const: false }, error: objectSchema({ code: { enum: ["invalid_action", "invalid_query", "package_defect"] }, message: { type: "string", minLength: 1 } }) })] };
}
interface EnvelopeSchema { definition: string; schema: object }
const requestSchemas = new WeakMap<OperationContract, Map<Operation, EnvelopeSchema>>();
const responseSchemas = new WeakMap<OperationContract, EnvelopeSchema>();
/** The cache belongs to one contract object, never a caller-supplied digest.
 * Compare its complete current definition on every call and keep a private
 * snapshot, so replacing or mutating a schema cannot reuse stale validation. */
function cachedRequestSchema(operation: Operation, contract: OperationContract): object {
  const definition = JSON.stringify(contract.inputSchema);
  let cached = requestSchemas.get(contract);
  if (!cached) { cached = new Map(); requestSchemas.set(contract, cached); }
  const previous = cached.get(operation);
  if (previous?.definition === definition) return previous.schema;
  const schema = requestSchema(operation, { ...contract, inputSchema: structuredClone(contract.inputSchema) });
  cached.set(operation, { definition, schema });
  return schema;
}
function cachedResponseSchema(contract: OperationContract): object {
  const definition = JSON.stringify(contract.outputSchema), previous = responseSchemas.get(contract);
  if (previous?.definition === definition) return previous.schema;
  const schema = responseSchema({ ...contract, outputSchema: structuredClone(contract.outputSchema) });
  responseSchemas.set(contract, { definition, schema });
  return schema;
}
export function makeRequest(packageDigest: Digest, operation: Operation, body: unknown, requestId: string): RequestEnvelope {
  return { protocolVersion: 1, requestId, packageDigest, inputDigest: canonicalDigest({ operation, body }), operation, body };
}
export function validateRequest(request: unknown, operation: Operation, contract: OperationContract): RequestEnvelope {
  const value = validateValue<RequestEnvelope>(cachedRequestSchema(operation, contract), request, "runtime request");
  if (value.inputDigest !== canonicalDigest({ operation, body: value.body })) throw new Error("Runtime request input digest mismatch");
  return value;
}
export function parseResponse(stdout: string, request: RequestEnvelope, contract: OperationContract): ResponseEnvelope {
  // JSON.parse rejects extra responses, prose, and truncated output. Whitespace is harmless.
  let decoded: unknown;
  try { decoded = JSON.parse(stdout); } catch { throw new Error("Runtime stdout is not one complete JSON response"); }
  const value = validateValue<ResponseEnvelope>(cachedResponseSchema(contract), decoded, "runtime response");
  if (value.requestId !== request.requestId || value.packageDigest !== request.packageDigest || value.inputDigest !== request.inputDigest) throw new Error("Runtime response correlation mismatch");
  if (value.ok && value.outputDigest !== canonicalDigest(value.output)) throw new Error("Runtime response output digest mismatch");
  return value;
}
