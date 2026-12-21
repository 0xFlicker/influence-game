import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { Window } from "happy-dom";
import { modelRouteMetadata } from "@influence/engine/model-route-metadata";
import { AdminSessionProvider } from "@/app/admin/admin-session";
import { MatchForm } from "@/components/games/puzzler/playtest-match-form";
import type { PuzzlerVersion } from "@/lib/puzzler-api";

const globals = [
  "window", "document", "navigator", "Element", "HTMLElement", "Node",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver",
] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

let dom: Window;
let client: QueryClient;

beforeEach(() => {
  dom = new Window({ url: "http://localhost:3001/admin/puzzler/games/hold/play" });
  const bindings = {
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  };
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: Reflect.get(bindings, key) ?? dom[key] });
  }
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => cleanup());
  client.clear();
  dom.close();
  for (const key of globals) {
    const desc = saved.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("MatchForm renders HouseSelect for outcome and reasoning with zero raw HTML select elements", () => {
  const version: PuzzlerVersion = {
    digest: "sha256:" + "d".repeat(64),
    competitionId: "comp-hold",
    slug: "hold",
    title: "HOLD",
    version: 1,
    status: "qualified",
    checked: true,
    checkedOutcome: { kind: "ranking" },
    playerCount: 2,
    criteriaId: "score",
    tiePolicyId: "order",
  };
  const mounted = render(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <MatchForm
          version={version}
          agents={[]}
          models={[
            {
              catalogId: "openai:gpt-6.3-astra",
              providerProfileId: "openai",
              modelId: "gpt-6.3-astra",
              displayName: "OpenAI gpt-6.3-astra",
              configured: true,
              available: true,
              defaultReasoningPolicy: "medium",
              allowedReasoningPolicies: ["low", "medium", "high"],
              experimental: false,
              notes: null,
              capabilityEvidence: "documented",
              metadata: modelRouteMetadata("openai:gpt-6.3-astra"),
              capabilities: {
                supportsImageInput: true,
                supportsStructuredOutput: true,
                supportsTools: true,
                supportsReasoningEffort: true,
                supportsToolReasoningEffort: false,
                usesMaxCompletionTokens: true,
                supportsTemperature: false,
                supportsOpenAIResponses: true,
                supportsPromptCacheRetention: true,
              },
            },
          ]}
          houseDefault="openai:gpt-6.3-astra"
          loadingChoices={false}
          canProduce={true}
        />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  expect(mounted.container.querySelectorAll("select")).toHaveLength(0);
  expect(mounted.getByText(/Play HOLD v1/)).toBeDefined();
  expect(mounted.getByRole("combobox", { name: "Outcome" })).toBeDefined();
  expect(mounted.getByRole("combobox", { name: "Reasoning effort" })).toBeDefined();
});
