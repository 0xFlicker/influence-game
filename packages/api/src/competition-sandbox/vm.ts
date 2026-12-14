import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { name, version } from "@jitl/quickjs-singlefile-mjs-release-sync/package.json";
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { canonicalDigest } from "@influence/engine/competitions/schemas";

export class SandboxOperationalError extends Error {
  override name = "SandboxOperationalError";
}
export class SandboxPackageError extends Error {
  override name = "SandboxPackageError";
  readonly privateDiagnostics?: Record<string, unknown>;
  constructor(message: string, options?: ErrorOptions & { privateDiagnostics?: Record<string, unknown> }) {
    super(message, options);
    if (options?.privateDiagnostics) this.privateDiagnostics = options.privateDiagnostics;
  }
}

export const runtimeDigest = canonicalDigest({ engine: name, version, abi: 1 });
const memoryLimit = 32 * 1024 * 1024;
const maxOutput = 8 * 1024 * 1024;
const maxTimeMs = 10_000;
const diagnosticTimeMs = 50;
let wasm: Promise<QuickJSWASMModule> | undefined;

async function loadVm() {
  try {
    return await (wasm ??= newQuickJSWASMModuleFromVariant(variant).then(engine => {
      // Warm up QuickJS WASM compilation once outside any guest deadline.
      const warmup = engine.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });
      try {
        const result = warmup.evalCode("JSON.stringify([1, 2, 3])", "warmup.js", { type: "global" });
        if (result.error) result.error.dispose();
        else result.value.dispose();
      } finally {
        warmup.dispose();
      }
      return engine;
    }));
  } catch (cause) {
    wasm = undefined;
    throw new SandboxOperationalError("Could not load the Puzzler WebAssembly runtime", { cause });
  }
}

// These are guest-only JS shims for the SDK. There are no host functions,
// module loaders, clocks, filesystem handles or network bindings in the guest.
const bootstrap = `
delete Math.random;
delete globalThis.SharedArrayBuffer;
delete globalThis.Atomics;
globalThis.console = { log() {}, warn() {}, error() {} };
globalThis.structuredClone = value => JSON.parse(JSON.stringify(value));
globalThis.TextEncoder = class {
  encode(text) {
    return Uint8Array.from(unescape(encodeURIComponent(String(text).toWellFormed())), c => c.charCodeAt(0));
  }
};
`;

function formatGuestDump(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 1_500);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "";
    const message = typeof record.message === "string" ? record.message : "";
    const stack = typeof record.stack === "string" ? record.stack : "";
    const combined = [name && message ? `${name}: ${message}` : (message || name), stack].filter(Boolean).join("\n");
    if (combined) return combined.slice(0, 1_500);
    try { return JSON.stringify(value).slice(0, 1_500); } catch { /* fall through */ }
  }
  return String(value).slice(0, 1_500);
}

/** A fresh runtime/heap per call. Only serialized JSON crosses this boundary. */
export async function evaluatePlugin(bundle: string, invocation: string, input: unknown = null, timeoutMs = maxTimeMs): Promise<string> {
  const engine = await loadVm();
  const vm = engine.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });
  const startedAt = performance.now();
  const limitMs = Math.min(timeoutMs || maxTimeMs, maxTimeMs);
  const deadline = startedAt + limitMs;
  const bundleBytes = Buffer.byteLength(bundle);
  const expired = () => performance.now() >= deadline;
  const failure = (phase: string, kind: string, guestError?: string) => new SandboxPackageError(
    expired()
      ? "Competition exceeded the execution time limit"
      : "Competition failed to return a JSON result within its resource limits",
    {
      privateDiagnostics: {
        kind: expired() ? "timeout" : kind,
        phase,
        elapsedMs: Math.round(performance.now() - startedAt),
        timeoutMs: limitMs,
        bundleBytes,
        ...(guestError ? { guestError } : {}),
      },
    },
  );
  const readError = (handle: Parameters<typeof vm.dump>[0]) => {
    // Keep diagnostic extraction under a short bounded interrupt handler so a
    // guest getter or toJSON hook on a thrown value cannot block the worker.
    const diagDeadline = performance.now() + diagnosticTimeMs;
    vm.runtime.setInterruptHandler(() => performance.now() >= diagDeadline);
    try { return formatGuestDump(vm.dump(handle)); }
    catch { return undefined; }
    finally { handle.dispose(); }
  };
  try {
    vm.runtime.setMemoryLimit(memoryLimit);
    vm.runtime.setMaxStackSize(512 * 1024);
    vm.runtime.setInterruptHandler(expired);
    const arg = vm.newString(JSON.stringify(input));
    try { vm.setProp(vm.global, "serializedInput", arg); }
    finally { arg.dispose(); }
    const script = `${bootstrap}
${bundle}
(async function() {
  const input = JSON.parse(serializedInput);
  return JSON.stringify(await (async function() { ${invocation} })());
})()`;
    const run = vm.evalCode(script, "plugin.js", { type: "global" });
    if (run.error) {
      throw failure("eval_code", "eval_error", readError(run.error));
    }
    try {
      // Guest promises may finish via microtasks. Never wait on host events or
      // let an unbounded chain of individually tiny jobs evade the deadline.
      while (vm.runtime.hasPendingJob() && !expired()) {
        const jobs = vm.runtime.executePendingJobs(32);
        if (jobs.error) {
          throw failure("pending_jobs", "job_error", readError(jobs.error));
        }
      }
      if (expired()) {
        const state = vm.getPromiseState(run.value);
        let guestError: string | undefined;
        if (state.type === "rejected") guestError = readError(state.error);
        else if (state.type === "fulfilled" && !state.notAPromise) state.value.dispose();
        throw failure("post_eval", "timeout", guestError);
      }
      const state = vm.getPromiseState(run.value);
      if (state.type === "pending") throw failure("promise_state", "promise_pending");
      if (state.type === "rejected") {
        throw failure("promise_state", "promise_rejected", readError(state.error));
      }
      try {
        if (vm.typeof(state.value) !== "string") throw failure("output_decode", "non_string_output");
        const text = vm.getString(state.value);
        if (Buffer.byteLength(text) > maxOutput) {
          throw new SandboxPackageError("Competition exceeded the result size limit", {
            privateDiagnostics: { kind: "output_limit", phase: "output_decode", byteLength: Buffer.byteLength(text), maxOutput, bundleBytes },
          });
        }
        return text;
      } finally { if (!state.notAPromise) state.value.dispose(); }
    } finally { run.value.dispose(); }
  } finally { vm.dispose(); }
}
