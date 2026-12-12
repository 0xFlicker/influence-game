import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { name, version } from "@jitl/quickjs-singlefile-mjs-release-sync/package.json";
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { canonicalDigest } from "@influence/engine/competitions/schemas";

export class SandboxOperationalError extends Error {
  override name = "SandboxOperationalError";
}
export class SandboxPackageError extends Error {
  override name = "SandboxPackageError";
}

export const runtimeDigest = canonicalDigest({ engine: name, version, abi: 1 });
const memoryLimit = 32 * 1024 * 1024;
const maxOutput = 8 * 1024 * 1024;
const maxTimeMs = 2_000;
let wasm: Promise<QuickJSWASMModule> | undefined;

async function loadVm() {
  try {
    return await (wasm ??= newQuickJSWASMModuleFromVariant(variant));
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

/** A fresh runtime/heap per call. Only serialized JSON crosses this boundary. */
export async function evaluatePlugin(bundle: string, invocation: string, input: unknown = null, timeoutMs = maxTimeMs): Promise<string> {
  const engine = await loadVm();
  const vm = engine.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });
  const deadline = performance.now() + Math.min(timeoutMs || maxTimeMs, maxTimeMs);
  const expired = () => performance.now() >= deadline;
  const failure = () => new SandboxPackageError(expired()
    ? "Competition exceeded the execution time limit"
    : "Competition failed to return a JSON result within its resource limits");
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
      run.error.dispose();
      throw failure();
    }
    try {
      // Guest promises may finish via microtasks. Never wait on host events or
      // let an unbounded chain of individually tiny jobs evade the deadline.
      while (vm.runtime.hasPendingJob() && !expired()) {
        const jobs = vm.runtime.executePendingJobs(32);
        if (jobs.error) {
          jobs.error.dispose();
          throw failure();
        }
      }
      if (expired()) throw failure();
      const state = vm.getPromiseState(run.value);
      if (state.type === "pending") throw failure();
      if (state.type === "rejected") {
        state.error.dispose();
        throw failure();
      }
      try {
        if (vm.typeof(state.value) !== "string") throw failure();
        const text = vm.getString(state.value);
        if (Buffer.byteLength(text) > maxOutput) throw new SandboxPackageError("Competition exceeded the result size limit");
        return text;
      } finally { if (!state.notAPromise) state.value.dispose(); }
    } finally { run.value.dispose(); }
  } finally { vm.dispose(); }
}
