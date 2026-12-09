import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import {
  PROVIDER_SAFETY_ID_PATTERN,
  gameSafetyIdentifier,
  normalizeProviderSafetyId,
} from "../provider-safety-id";
import { createProviderAdapter } from "../provider-adapters";
import { createLlmProviderRuntimesFromEnv } from "../llm-client";
import { modelCatalogEntryById, resolveProviderManifest } from "../model-catalog";
import { contextSourceHash } from "../context-adaptation";
import type { ModelInvocation, ProviderRuntimeDescriptor } from "../model-invocation";

const baseInvocation: ModelInvocation = {
  messages: [
    { role: "system", content: "You are a game player." },
    { role: "user", content: "Say hello." },
  ],
  result: { kind: "text" },
  outputTokenLimit: 256,
};

function runtimeFor(catalogId: string, safetyIdentifier?: string): ProviderRuntimeDescriptor {
  const entry = modelCatalogEntryById(catalogId)!;
  return {
    catalogId: entry.id,
    providerProfileId: entry.providerProfileId,
    modelId: entry.modelId,
    modelCapabilities: entry.capabilities,
    reasoningPolicy: "low",
    ...(safetyIdentifier !== undefined && { safetyIdentifier }),
  };
}

describe("provider safety identifier helpers", () => {
  test("normalizes valid IDs and rejects invalid or PII-bearing strings", () => {
    expect(normalizeProviderSafetyId("u_0123456789abcdef0123456789abcdef")).toBe("u_0123456789abcdef0123456789abcdef");
    expect(normalizeProviderSafetyId("g_550e8400-e29b-41d4-a716-446655440000")).toBe("g_550e8400-e29b-41d4-a716-446655440000");
    expect(normalizeProviderSafetyId("  g_abc-123  ")).toBe("g_abc-123");
    expect(normalizeProviderSafetyId("")).toBeUndefined();
    expect(normalizeProviderSafetyId(null)).toBeUndefined();
    expect(normalizeProviderSafetyId(undefined)).toBeUndefined();
    expect(normalizeProviderSafetyId("User_Upper")).toBeUndefined();
    expect(normalizeProviderSafetyId("user@example.com")).toBeUndefined();
    expect(normalizeProviderSafetyId("did:privy:abc123")).toBeUndefined();
    expect(normalizeProviderSafetyId("a".repeat(64))).toBeUndefined();
    expect(normalizeProviderSafetyId("a".repeat(63))).toBe("a".repeat(63));
  });

  test("derives direct g_<uuid> for UUID game IDs and hashes non-conforming IDs", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    expect(gameSafetyIdentifier(uuid)).toBe(`g_${uuid}`);
    expect(gameSafetyIdentifier(uuid.toUpperCase())).toBe(`g_${uuid}`);

    const weird = "game:with:colons/and/way/too/many/characters/123456789012345678901234567890";
    const hashed = gameSafetyIdentifier(weird);
    expect(hashed).toMatch(/^g_[a-f0-9]{32}$/);
    expect(PROVIDER_SAFETY_ID_PATTERN.test(hashed)).toBe(true);
    expect(gameSafetyIdentifier(weird)).toBe(hashed);
  });

  test("does not alter contextSourceHash when safetyIdentifier is set", () => {
    const withoutId = contextSourceHash(baseInvocation);
    const withId = contextSourceHash({
      ...baseInvocation,
      safetyIdentifier: "g_550e8400-e29b-41d4-a716-446655440000",
    });
    expect(withId).toBe(withoutId);
  });
});

describe("provider adapter safety identifier compilation", () => {
  const gameId = gameSafetyIdentifier("550e8400-e29b-41d4-a716-446655440000");
  const openAIClient = new OpenAI({ apiKey: "test-key" });
  const anthropicClient = new Anthropic({ apiKey: "test-key" });
  const googleClient = new GoogleGenAI({ apiKey: "test-key", vertexai: false, apiVersion: "v1beta" });

  test("OpenAI Responses and Chat Completions attach safety_identifier", () => {
    const adapter = createProviderAdapter("openai", openAIClient);

    const responsesReq = adapter.compile(baseInvocation, runtimeFor("openai:gpt-6.2-sol", gameId));
    expect(responsesReq.transport).toBe("openai.responses");
    expect((responsesReq.body as Record<string, unknown>).safety_identifier).toBe(gameId);

    const chatRuntime: ProviderRuntimeDescriptor = {
      ...runtimeFor("openai:gpt-6.2-sol", gameId),
      modelCapabilities: {
        ...modelCatalogEntryById("openai:gpt-6.2-sol")!.capabilities,
        supportsOpenAIResponses: false,
      },
    };
    const chatReq = adapter.compile(baseInvocation, chatRuntime);
    expect(chatReq.transport).toBe("openai.chat_completions");
    expect((chatReq.body as Record<string, unknown>).safety_identifier).toBe(gameId);
  });

  test("Anthropic Messages attaches metadata.user_id", () => {
    const adapter = createProviderAdapter("anthropic", anthropicClient);
    const req = adapter.compile(baseInvocation, runtimeFor("anthropic:claude-haiku-5-5", gameId));
    expect(req.transport).toBe("anthropic.messages");
    expect((req.body as Record<string, unknown>).metadata).toEqual({ user_id: gameId });
  });

  test("xAI Responses attaches safety_identifier", () => {
    const adapter = createProviderAdapter("xai", openAIClient);
    const req = adapter.compile(baseInvocation, runtimeFor("xai:grok-4.3", gameId));
    expect(req.transport).toBe("xai.responses");
    expect((req.body as Record<string, unknown>).safety_identifier).toBe(gameId);
  });

  test("Meta Muse Responses attaches safety_identifier", () => {
    const adapter = createProviderAdapter("meta-muse", openAIClient);
    for (const catalogId of ["meta-muse:muse-ember-1.0", "meta-muse:muse-ember-1.1"]) {
      const req = adapter.compile(baseInvocation, runtimeFor(catalogId, gameId));
      expect(req.transport).toBe("meta-muse.responses");
      expect((req.body as Record<string, unknown>).safety_identifier).toBe(gameId);
    }
  });

  test("Google Interactions attaches labels.safety_identifier", () => {
    const adapter = createProviderAdapter("google", googleClient);
    const req = adapter.compile(baseInvocation, runtimeFor("google:gemini-3.5-flash-lite", gameId));
    expect(req.transport).toBe("google.interactions");
    expect((req.body as Record<string, unknown>).labels).toEqual({ safety_identifier: gameId });
  });

  test("Katana and local OpenAI-compatible adapters omit safety_identifier", () => {
    const katanaAdapter = createProviderAdapter("katana", openAIClient);
    const katanaReq = katanaAdapter.compile(baseInvocation, runtimeFor("katana:glm-5-3-flash-private", gameId));
    expect((katanaReq.body as Record<string, unknown>).safety_identifier).toBeUndefined();
    expect((katanaReq.body as Record<string, unknown>).user).toBeUndefined();

    const localAdapter = createProviderAdapter("lm-studio", openAIClient);
    const localReq = localAdapter.compile(baseInvocation, {
      catalogId: "lm-studio:test",
      providerProfileId: "lm-studio",
      modelId: "local-model",
      modelCapabilities: modelCatalogEntryById("katana:glm-5-3-flash-private")!.capabilities,
      reasoningPolicy: "low",
      safetyIdentifier: gameId,
    });
    expect((localReq.body as Record<string, unknown>).safety_identifier).toBeUndefined();
    expect((localReq.body as Record<string, unknown>).user).toBeUndefined();
  });

  test("invocation safetyIdentifier overrides runtime and invalid values are omitted", () => {
    const adapter = createProviderAdapter("openai", openAIClient);
    const override = "u_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const overridden = adapter.compile(
      { ...baseInvocation, safetyIdentifier: override },
      runtimeFor("openai:gpt-6.2-sol", gameId),
    );
    expect((overridden.body as Record<string, unknown>).safety_identifier).toBe(override);

    const invalid = adapter.compile(baseInvocation, runtimeFor("openai:gpt-6.2-sol", "BAD@EMAIL.COM"));
    expect((invalid.body as Record<string, unknown>).safety_identifier).toBeUndefined();
  });

  test("createLlmProviderRuntimesFromEnv propagates safetyIdentifier to runtimes", () => {
    const runtimes = createLlmProviderRuntimesFromEnv(
      resolveProviderManifest([{ catalogId: "google:gemini-3.5-flash-lite" }]),
      { GEMINI_API_KEY: "test-gemini-key" },
      { safetyIdentifier: gameId },
    );
    expect(runtimes?.[0]?.safetyIdentifier).toBe(gameId);
    const req = runtimes![0]!.adapter.compile(baseInvocation, runtimes![0]!);
    expect((req.body as Record<string, unknown>).labels).toEqual({ safety_identifier: gameId });
  });
});
