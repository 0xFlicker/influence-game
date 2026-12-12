import { describe, expect, test } from "bun:test";
import { renderExecutionConfig, resolveRenderExecution } from "../render-execution-config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const policy = readFileSync(resolve(import.meta.dir, "../../../../deployment/render-execution.json"), "utf8");

describe("release-owned rendering policy", () => {
  test("the checked release policy selects modes and ignores obsolete rollout flags", () => {
    expect(renderExecutionConfig({ INFLUENCE_DEPLOYMENT_ENVIRONMENT: "prod", POSTGAME_MEDIA_EXECUTION_MODE: "remote" }).mode).toBe(resolveRenderExecution(policy, "prod").mode);
    const stage = renderExecutionConfig({ INFLUENCE_DEPLOYMENT_ENVIRONMENT: "staging" });
    expect(stage.mode).toBe(resolveRenderExecution(policy, "staging").mode);
    expect(stage.network).toBe("direct");
    expect(stage.configDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
  test("local releases permit inherited host bindings; remote releases require explicit bindings", () => {
    for (const [environment, nodeEnv] of [["prod", "production"], ["staging", "staging"]] as const) {
      if (resolveRenderExecution(policy, environment).mode === "local") {
        expect(renderExecutionConfig({ NODE_ENV: nodeEnv }).environment).toBe(environment);
      } else {
        expect(() => renderExecutionConfig({ NODE_ENV: nodeEnv })).toThrow("explicit INFLUENCE_DEPLOYMENT_ENVIRONMENT");
        expect(renderExecutionConfig({ NODE_ENV: nodeEnv, INFLUENCE_DEPLOYMENT_ENVIRONMENT: environment }).environment).toBe(environment);
      }
    }
    expect(() => renderExecutionConfig({ NODE_ENV: "staging", INFLUENCE_DEPLOYMENT_ENVIRONMENT: "prod" })).toThrow("conflicts");
  });
  test("packaged releases require a binding and reject retired tailnet or direct-ECS targets", () => {
    const valid = JSON.stringify({
      schemaVersion: 1,
      environments: {
        staging: {
          mode: "remote",
          network: "direct",
          targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
        },
      },
    });
    const retiredTailnet = JSON.stringify({
      schemaVersion: 1,
      environments: {
        staging: {
          mode: "remote",
          network: "tailnet",
          apiOrigin: "https://influence-staging.tail8a79ed.ts.net",
        },
      },
    });
    const retiredExisting = JSON.stringify({
      schemaVersion: 1,
      environments: {
        staging: {
          mode: "remote",
          network: "direct",
          targets: { trailer: "existing", "studio-export": "aws-batch" },
        },
      },
    });
    expect(() => resolveRenderExecution(valid, undefined, true)).toThrow("must bind");
    expect(() => resolveRenderExecution(valid, "unknown")).toThrow("must bind");
    expect(() => resolveRenderExecution(retiredTailnet, "staging")).toThrow("retired");
    expect(() => resolveRenderExecution(retiredExisting, "staging")).toThrow("retired");
    expect(resolveRenderExecution(valid, "staging").mode).toBe("remote");
    expect(resolveRenderExecution(valid + "\n", "staging").configDigest).not.toBe(resolveRenderExecution(valid, "staging").configDigest);
  });
});
