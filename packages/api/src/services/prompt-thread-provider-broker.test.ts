import { describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_OPENAI_API_BASE_URL,
  OPENAI_WIF_SENTINEL_API_KEY,
} from "@influence/engine/aws-oidc-auth";
import {
  PROMPT_THREAD_PANEL_MODEL,
  PromptThreadBrokerError,
  PromptThreadProviderBroker,
  createPromptThreadOpenAIClient,
} from "./prompt-thread-provider-broker.js";
import { createPrivateWorkspace, withRunMutationLock } from "./prompt-thread-workspace.js";

const cells = [
  { cellId: "one", ordinal: 1, actorId: "finn", lineage: "branch-a" },
  { cellId: "two", ordinal: 2, actorId: "lyra", lineage: "branch-a", controlReturnTurn: true },
];

const text = { format: { type: "json_schema", name: "panel_response", strict: true,
  schema: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false } } };

describe("PromptThreadProviderBroker", () => {
  it("admits each planned cell once and in manifest order", () => {
    const broker = new PromptThreadProviderBroker(cells);
    expect(() => broker.prepare({ cellId: "two", model: PROMPT_THREAD_PANEL_MODEL, request: {} }))
      .toThrow(PromptThreadBrokerError);
    const prepared = broker.prepare({ cellId: "one", model: PROMPT_THREAD_PANEL_MODEL, request: { input: "normal" } });
    const receipt = broker.recordComplete(prepared, {
      id: "response-1",
      status: "completed",
      usage: { input_tokens_details: { cached_tokens: 0 } },
    }, 12);
    expect(receipt.cachedInputTokens).toBe(0);
    expect(() => broker.prepare({ cellId: "one", model: PROMPT_THREAD_PANEL_MODEL, request: {} }))
      .toThrow(PromptThreadBrokerError);
  });

  it("pins the model and transforms only a control return prefix", () => {
    const broker = new PromptThreadProviderBroker([
      { ...cells[0]!, firstCall: true, requestedServiceTier: "flex", maxCostUsd: 0.25 },
      { ...cells[1]!, requestedServiceTier: "flex", maxCostUsd: 0.25 },
    ], 0.5);
    expect(() => broker.prepare({ cellId: "one", model: "gpt-5.4-nano", request: {} }))
      .toThrow(PromptThreadBrokerError);
    const first = broker.prepare({ cellId: "one", model: PROMPT_THREAD_PANEL_MODEL, request: { input: "normal" } });
    broker.recordComplete(first, {
      status: "completed",
      service_tier: "flex",
      usage: { input_tokens_details: { cached_tokens: 0 } },
    }, 1);
    const control = broker.prepare({
      cellId: "two",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { input: "same remainder" },
    });
    expect(control.request.instructions).toMatch(
      /^\[influence-cache-prefix:x1:[a-f0-9]{24}\]\n$/u,
    );
    expect(control.controlPrefixBeforeDigest).not.toBe(control.controlPrefixAfterDigest);
  });

  it("salts the first provider prefix by approved actor lineage", () => {
    const broker = new PromptThreadProviderBroker([
      { cellId: "one", ordinal: 1, actorId: "finn", lineage: "lineage-a" },
      { cellId: "two", ordinal: 2, actorId: "finn", lineage: "lineage-b" },
    ]);
    const first = broker.prepare({
      cellId: "one",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { input: "same", instructions: "same" },
    });
    broker.recordComplete(first, {
      status: "completed",
      usage: { input_tokens_details: { cached_tokens: 0 } },
    }, 1);
    const second = broker.prepare({
      cellId: "two",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { input: "same", instructions: "same" },
    });

    expect(first.request.instructions).toMatch(
      /^\[influence-cache-prefix:v1:[a-f0-9]{24}\]\nsame$/u,
    );
    expect(second.request.instructions).toMatch(
      /^\[influence-cache-prefix:v1:[a-f0-9]{24}\]\nsame$/u,
    );
    expect(second.request.instructions).not.toBe(first.request.instructions);
  });

  it("rejects contaminated first calls, tier drift, and over-reservation", () => {
    expect(() => new PromptThreadProviderBroker([
      { ...cells[0]!, maxCostUsd: 2 },
    ], 1)).toThrow(new PromptThreadBrokerError("spend_cap"));

    const broker = new PromptThreadProviderBroker([
      { ...cells[0]!, firstCall: true, requestedServiceTier: "flex" },
    ]);
    const prepared = broker.prepare({
      cellId: "one",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { input: "normal" },
    });
    expect(() => broker.recordComplete(prepared, {
      status: "completed",
      service_tier: "flex",
      usage: { input_tokens_details: { cached_tokens: 1 } },
    }, 1)).toThrow(new PromptThreadBrokerError("cache_contaminated"));
  });

  it("journals a complete injected provider response under the workspace lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "prompt-thread-broker-"));
    const workspace = await createPrivateWorkspace(root, { gitWorktreeRoots: [] });
    const broker = new PromptThreadProviderBroker([{ ...cells[0]!, lineage: "opaque-lineage" }]);
    await withRunMutationLock(workspace, "run-1", async (lock) => {
      const result = await broker.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request: {
          model: PROMPT_THREAD_PANEL_MODEL,
          prompt_cache_key: "opaque-lineage",
          input: "x".repeat(1_024),
          text,
        },
      }, async () => ({ id: "response-1", status: "completed", usage: { input_tokens_details: { cached_tokens: 0 } } }));
      expect(result.receipt.responseId).toBe("response-1");
    });
  });

  it("accepts native JSON Schema and rejects tool requests for panel cells", async () => {
    const root = await mkdtemp(join(tmpdir(), "prompt-thread-broker-tools-"));
    const workspace = await createPrivateWorkspace(root, { gitWorktreeRoots: [] });
    const broker = new PromptThreadProviderBroker([{ ...cells[0]!, lineage: "opaque-lineage" }]);
    const request = {
      model: PROMPT_THREAD_PANEL_MODEL,
      prompt_cache_key: "opaque-lineage",
      input: "x".repeat(1_024),
      text,
    };
    await withRunMutationLock(workspace, "run-tools", async (lock) => {
      const result = await broker.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request,
      }, async () => ({
        id: "response-tools",
        status: "completed",
        usage: { input_tokens_details: { cached_tokens: 0 } },
      }));
      expect(result.receipt.responseId).toBe("response-tools");
    });

    const malformed = new PromptThreadProviderBroker([{ ...cells[0]!, lineage: "opaque-lineage" }]);
    expect(() => malformed.prepare({
      cellId: "one",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { ...request, tools: [{ type: "function", name: "unsafe" }] },
    })).not.toThrow();
    const malformedRoot = await mkdtemp(join(tmpdir(), "prompt-thread-broker-bad-tools-"));
    const malformedWorkspace = await createPrivateWorkspace(malformedRoot, { gitWorktreeRoots: [] });
    await withRunMutationLock(malformedWorkspace, "run-bad-tools", async (lock) => {
      await expect(malformed.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request: { ...request, tools: [{ type: "function", name: "unsafe" }] },
      }, async () => ({ status: "completed" })))
        .rejects.toThrow(new PromptThreadBrokerError("invalid_request"));
    });
  });

  it("injects the approved provider envelope and rejects conflicting tiers or ceilings", async () => {
    const root = await mkdtemp(join(tmpdir(), "prompt-thread-broker-envelope-"));
    const workspace = await createPrivateWorkspace(root, { gitWorktreeRoots: [] });
    const broker = new PromptThreadProviderBroker([{
      ...cells[0]!,
      lineage: "opaque-lineage",
      requestedServiceTier: "flex",
      estimatedInputTokens: 300,
      maxOutputTokens: 40,
    }]);
    const request = {
      model: PROMPT_THREAD_PANEL_MODEL,
      prompt_cache_key: "opaque-lineage",
      input: "x".repeat(1_024),
      max_output_tokens: 40,
      text,
    };

    expect(() => broker.prepare({
      cellId: "one",
      model: PROMPT_THREAD_PANEL_MODEL,
      request: { ...request, service_tier: "auto" },
    })).toThrow(new PromptThreadBrokerError("tier_mismatch"));

    await withRunMutationLock(workspace, "run-envelope", async (lock) => {
      await expect(broker.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request: { ...request, input: "x".repeat(1_200) },
      }, async () => ({ status: "completed", service_tier: "flex" })))
        .rejects.toThrow(new PromptThreadBrokerError("invalid_request"));

      await expect(broker.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request: { ...request, max_output_tokens: 41 },
      }, async () => ({ status: "completed", service_tier: "flex" })))
        .rejects.toThrow(new PromptThreadBrokerError("invalid_request"));

      const result = await broker.dispatch(lock, {
        cellId: "one",
        model: PROMPT_THREAD_PANEL_MODEL,
        request,
      }, async (finalRequest) => {
        expect(finalRequest).toMatchObject({
          service_tier: "flex",
          store: false,
          max_output_tokens: 40,
        });
        return {
          status: "completed",
          service_tier: "flex",
          usage: { input_tokens_details: { cached_tokens: 0 } },
        };
      });
      expect(result.receipt.effectiveServiceTier).toBe("flex");
    });
  });

  it("brokers a strict curator Responses request without panel cache controls", async () => {
    const root = await mkdtemp(join(tmpdir(), "prompt-thread-curator-broker-"));
    const workspace = await createPrivateWorkspace(root, { gitWorktreeRoots: [] });
    const broker = new PromptThreadProviderBroker([{
      cellId: "curator-1",
      ordinal: 1,
      actorId: "finn",
      lineage: "",
      requestedServiceTier: "flex",
      maxCostUsd: 0.1,
    }], 0.1, {
      model: "frontier-curator",
      requestKind: "curator",
    });
    await withRunMutationLock(workspace, "curator-run", async (lock) => {
      const result = await broker.dispatch(lock, {
        cellId: "curator-1",
        model: "frontier-curator",
        request: {
          model: "frontier-curator",
          input: "{}",
          service_tier: "flex",
          text,
        },
      }, async (request) => ({
        id: "curator-response",
        status: "completed",
        service_tier: "flex",
        output_text: "{\"items\":[]}",
        echoedCacheKey: request.prompt_cache_key,
      }));
      expect(result.response).toMatchObject({
        echoedCacheKey: undefined,
      });
    });
  });

  it("prefers AWS OIDC WIF with pinned canonical OpenAI baseURL over ambient OPENAI_API_KEY", () => {
    const prevKey = process.env.OPENAI_API_KEY;
    const prevBase = process.env.OPENAI_BASE_URL;
    const prevIdp = process.env.OPENAI_IDENTITY_PROVIDER_ID;
    const prevSa = process.env.OPENAI_SERVICE_ACCOUNT_ID;
    process.env.OPENAI_API_KEY = "sk-static-ambient";
    process.env.OPENAI_BASE_URL = "http://localhost:1234/v1";
    process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_pt";
    process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_pt";
    try {
      const wifClient = createPromptThreadOpenAIClient();
      expect(wifClient.apiKey).toBe(OPENAI_WIF_SENTINEL_API_KEY);
      expect(wifClient.baseURL).toBe(DEFAULT_OPENAI_API_BASE_URL);

      const explicitClient = createPromptThreadOpenAIClient("sk-explicit-override");
      expect(explicitClient.apiKey).toBe("sk-explicit-override");
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = prevBase;
      if (prevIdp === undefined) delete process.env.OPENAI_IDENTITY_PROVIDER_ID; else process.env.OPENAI_IDENTITY_PROVIDER_ID = prevIdp;
      if (prevSa === undefined) delete process.env.OPENAI_SERVICE_ACCOUNT_ID; else process.env.OPENAI_SERVICE_ACCOUNT_ID = prevSa;
    }
  });
});
