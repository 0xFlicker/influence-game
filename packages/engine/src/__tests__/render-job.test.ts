import {expect,test} from "bun:test";
import {ACTIVE_RENDER_JOB_STATES,decodeRenderInput,decodeRenderJobState,isActiveRenderJobState,isRenderJobState,RENDER_JOB_STATES,TERMINAL_RENDER_JOB_STATES} from "../render-job";
import {resolveRenderExecution,studioRenderEnabled} from "../render-execution-config";
test("render inputs reject unknown variants and path traversal",()=> {
  for(const path of ["../x","assets/../x","assets//x","/manifest.json","assets/x?token=y","assets\\x"])
    expect(()=>decodeRenderInput({version:1,workload:"studio-export",selectionHash:`sha256:${"a".repeat(64)}`,files:[{path,sha256:"b".repeat(64),byteLength:1}]})).toThrow();
  expect(()=>decodeRenderInput({version:1,workload:"trailer",gameId:"game",renderVersion:1,command:"override"})).toThrow();
});
test("Batch targets are explicit workload policy and reject retired or fallback targets",()=> {
  const environments={staging:{mode:"remote",network:"direct",targets:{trailer:"aws-batch","studio-export":"aws-batch"}}};
  expect(resolveRenderExecution(JSON.stringify({schemaVersion:1,environments}),"staging").targets?.trailer).toBe("aws-batch");
  environments.staging.targets.trailer="existing";
  expect(()=>resolveRenderExecution(JSON.stringify({schemaVersion:1,environments}),"staging")).toThrow("Invalid render targets");
  environments.staging.targets.trailer="fallback";
  expect(()=>resolveRenderExecution(JSON.stringify({schemaVersion:1,environments}),"staging")).toThrow("Invalid render targets");
});
test("native Studio rendering is available only under the development local policy",()=> {
  const local=resolveRenderExecution(JSON.stringify({schemaVersion:1,environments:{}}),undefined);
  expect(studioRenderEnabled(local)).toBe(true);
  for(const environment of ["prod","staging"] as const)expect(studioRenderEnabled({...local,environment})).toBe(false);
  expect(studioRenderEnabled({...local,mode:"remote"})).toBe(false);
});
test("RenderJobState includes preparing as an active pre-upload state and rejects unknown values",()=> {
  expect(RENDER_JOB_STATES[0]).toBe("preparing");
  expect(ACTIVE_RENDER_JOB_STATES).toContain("preparing");
  expect(TERMINAL_RENDER_JOB_STATES).not.toContain("preparing");
  expect(isRenderJobState("preparing")).toBe(true);
  expect(isActiveRenderJobState("preparing")).toBe(true);
  expect(decodeRenderJobState("preparing")).toBe("preparing");
  for (const state of TERMINAL_RENDER_JOB_STATES) expect(isActiveRenderJobState(state)).toBe(false);
  for (const invalid of ["", "pending", "PREPARING", null, 42]) {
    expect(isRenderJobState(invalid)).toBe(false);
    expect(() => decodeRenderJobState(invalid)).toThrow("Invalid render job state");
  }
});
