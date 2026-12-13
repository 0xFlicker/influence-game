import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { makeRequest, parseResponse, roleForOperation, validateRequest, CompetitionRuntimeError, type Operation, type RequestEnvelope, type ResponseEnvelope } from "@influence/engine/competitions/protocol";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import { evaluatePlugin, runtimeDigest, SandboxPackageError } from "../../competition-sandbox/vm";
export { SandboxOperationalError, SandboxPackageError } from "../../competition-sandbox/vm";

export async function verifyInstalledPackage(artifact: BuiltCompetitionPackage): Promise<void> {
  if (packageDigest(artifact.manifest) !== artifact.packageDigest) throw new SandboxPackageError("Package manifest digest mismatch");
  const expected = new Set(artifact.manifest.files.map(file => file.path));
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new SandboxPackageError("Package symlinks are forbidden");
      if (entry.isDirectory()) await visit(join(directory, entry.name), relative + "/");
      else if (!entry.isFile() || !expected.has(relative)) throw new SandboxPackageError("Undeclared package artifact");
    }
  };
  await visit(artifact.directory, "");
  for (const file of artifact.manifest.files) {
    const path = join(artifact.directory, file.path);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size !== file.byteLength || byteDigest(new Uint8Array(await Bun.file(path).arrayBuffer())) !== file.sha256) throw new SandboxPackageError("Package artifact integrity failure");
  }
}

export interface RuntimeInvocation {
  package: BuiltCompetitionPackage;
  operation: Operation;
  body: unknown;
  requestId?: string;
  timeoutMs?: number;
}
export interface RuntimeInvocationResult { output: unknown; stderr: string; request: RequestEnvelope; response: ResponseEnvelope }
export async function runCompetitionOperation(input: RuntimeInvocation): Promise<RuntimeInvocationResult> {
  const { manifest, packageDigest: digest, directory } = input.package;
  if (manifest.runtimeImage !== runtimeDigest || manifest.platform !== "wasm32") throw new SandboxPackageError("Unsupported competition runtime");
  if (packageDigest(manifest) !== digest) throw new SandboxPackageError("Package manifest digest mismatch");
  const contract = manifest.contracts[input.operation];
  const request = makeRequest(digest, input.operation, input.body, input.requestId ?? randomUUID());
  validateRequest(request, input.operation, contract);
  const role = roleForOperation(input.operation);
  const file = manifest.files.find(file => file.role === role && file.path === manifest.entries[role]);
  if (!file) throw new SandboxPackageError("Missing competition operation bundle");
  const bundle = await readFile(join(directory, file.path));
  if (byteDigest(bundle) !== file.sha256) throw new SandboxPackageError("Competition operation bundle integrity failure");

  return invokeGuest(input, request, bundle.toString("utf8"));
}

/** Only the presentation entry can be replaced. The installed package owns the
 * schema, request validation and every other operation, including observe. */
export async function runPresenter(artifact: BuiltCompetitionPackage, source: string, body: unknown) {
  const input: RuntimeInvocation = { package: artifact, operation: "present", body };
  const request = makeRequest(artifact.packageDigest, "present", body, randomUUID());
  validateRequest(request, "present", artifact.manifest.contracts.present);
  return (await invokeGuest(input, request, source)).output;
}
async function invokeGuest(input: RuntimeInvocation, request: RequestEnvelope, bundle: string): Promise<RuntimeInvocationResult> {
  const { manifest, packageDigest: digest } = input.package;
  const role = roleForOperation(input.operation);
  const contract = manifest.contracts[input.operation];
  // Guest exceptions may mention hidden information. The host supplies all
  // correlation fields and error text, then validates the full response.
  let text: string;
  try {
    text = await evaluatePlugin(bundle, `
      const op = plugin.operations[input.operation];
      if (plugin.role !== input.role || sdk.default["competitions/schemas"].canonicalDigest({
        inputSchema: op.inputSchema, outputSchema: op.outputSchema
      }) !== input.contract) throw Error("Unexpected contract");
      try { return { ok: true, output: await op.run(input.body) }; }
      catch (error) {
        return {
          ok: false,
          code: error instanceof Error ? error.code : null,
          name: error instanceof Error ? String(error.name).slice(0, 120) : null,
          message: error instanceof Error ? String(error.message).slice(0, 1000) : String(error).slice(0, 1000),
          stack: error instanceof Error && typeof error.stack === "string" ? error.stack.slice(0, 1500) : null,
        };
      }`, { role, operation: input.operation, body: request.body, contract: canonicalDigest(contract) }, input.timeoutMs);
  } catch (error) {
    if (error instanceof SandboxPackageError) {
      throw new SandboxPackageError(error.message, {
        cause: error.cause,
        privateDiagnostics: { operation: input.operation, role, ...error.privateDiagnostics },
      });
    }
    throw error;
  }
  const correlation = { protocolVersion: 1, requestId: request.requestId, packageDigest: digest, inputDigest: request.inputDigest };
  let response: ResponseEnvelope;
  let guestDetail: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(text);
    if (value.ok === true && Object.keys(value).sort().join() === "ok,output") {
      response = parseResponse(JSON.stringify({ ...correlation, ...value, outputDigest: canonicalDigest(value.output) }), request, contract);
    } else if (value.ok === false && (value.code === "invalid_action" || value.code === "invalid_query")) {
      const message = value.code === "invalid_action" ? "Action is not legal in this decision" : "Query is not legal for this audience";
      response = parseResponse(JSON.stringify({ ...correlation, ok: false, error: { code: value.code, message } }), request, contract);
    } else {
      guestDetail = {
        guestOk: value?.ok ?? null,
        ...(value?.code != null ? { guestCode: value.code } : {}),
        ...(typeof value?.name === "string" ? { guestErrorName: value.name } : {}),
        ...(typeof value?.message === "string" ? { guestErrorMessage: value.message } : {}),
        ...(typeof value?.stack === "string" ? { guestErrorStack: value.stack } : {}),
      };
      throw new Error("Invalid result");
    }
  } catch (error) {
    throw new SandboxPackageError("Competition package failed its runtime contract", {
      privateDiagnostics: {
        operation: input.operation,
        role,
        ...(guestDetail ?? {}),
        contractError: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
      },
    });
  }
  if (!response.ok) throw new CompetitionRuntimeError(response.error.code, response.error.message);
  return { output: response.output, stderr: "", request, response };
}
