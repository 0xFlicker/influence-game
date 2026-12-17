import { expect, setSystemTime, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MODEL_REASONING_POLICIES, modelCatalogEntryById } from "@influence/engine/model-catalog";
import type { ProviderModelInventoryEntry } from "@/lib/api";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import { ProviderRouteEditor } from "@/app/admin/games/new/create-game-form";
import { ModelPreferencePicker } from "./model-preference-picker";

const auth = { account: { id: "admin", roles: ["admin"] } } as InfluenceAuthState;
function inventory(catalogId: string): ProviderModelInventoryEntry {
  const model = modelCatalogEntryById(catalogId)!;
  return { ...model, catalogId, configured: true, available: true,
    experimental: model.evaluationStatus !== "game-ready",
    allowedReasoningPolicies: MODEL_REASONING_POLICIES.filter(policy => policy === "action-policy" || model.allowedReasoningEfforts.includes(policy)),
    notes: "Experimental model. Capabilities are inferred, pricing may be unknown; exact strict JSON responses remain required.",
  };
}

test("character, House and fallback controls show the same readable price without developer notes", () => {
  const model = inventory("katana:kimi-k3");
  const picker = renderToStaticMarkup(<InfluenceAuthContext.Provider value={auth}>
    <ModelPreferencePicker value={{ catalogId: model.catalogId }} inventory={[model]} onChange={() => {}} />
  </InfluenceAuthContext.Provider>);
  const entries = [{ catalogId: model.catalogId, uiId: "primary", reasoningPolicy: "action-policy" as const }];
  const route = renderToStaticMarkup(<ProviderRouteEditor labelPrefix="House " entries={entries} activeRoute={entries}
    models={[{ ...model, supportsImageInput: model.capabilities.supportsImageInput }]} visualMode={false} onChange={() => {}} />);
  const fallbackEntries = [{ catalogId: "openai:gpt-6-luna", uiId: "primary", reasoningPolicy: "action-policy" as const },
    { ...entries[0]!, uiId: "fallback", maxCallsPerGame: 5 }];
  const fallback = renderToStaticMarkup(<ProviderRouteEditor entries={fallbackEntries} activeRoute={fallbackEntries}
    models={[model]} visualMode={false} onChange={() => {}} />);
  for (const html of [picker, route, fallback]) {
    expect(html).toContain("$0.244 input / $11.016 output per 1M tokens (USD)");
    expect(html).not.toMatch(/Experimental|inferred|strict JSON|pricing may be unknown|999999/);
  }
});

test("catalog pricing is available before discovery and unknown models stay unpriced", () => {
  for (const [catalogId, expected] of [["openai:gpt-6-luna", "$0.05 input / $0.25 output"], ["openai:gpt-6.1-sol", "$2.00 input / $10.00 output"], ["katana:unlisted-example", "Pricing unavailable"]]) {
    const html = renderToStaticMarkup(<InfluenceAuthContext.Provider value={auth}>
      <ModelPreferencePicker value={{ catalogId: catalogId! }} inventory={[]} onChange={() => {}} />
    </InfluenceAuthContext.Provider>);
    expect(html).toContain(expected!);
    expect(html).not.toMatch(/Experimental|inferred|strict JSON/);
  }
});

test("a saved retiring preference and the route picker show the date and provider replacement", () => {
  const model = inventory("openai:gpt-5-nano");
  const entries = [{ catalogId: model.catalogId, uiId: "primary", reasoningPolicy: "action-policy" as const }];
  try {
    setSystemTime(new Date("2026-12-10T23:59:59Z"));
    const picker = renderToStaticMarkup(<InfluenceAuthContext.Provider value={auth}>
      <ModelPreferencePicker value={{ catalogId: model.catalogId }} inventory={[model]} onChange={() => {}} />
    </InfluenceAuthContext.Provider>);
    expect(picker).toContain("Retires Dec 11, 2026 (UTC) · Provider recommends OpenAI gpt-6-luna");

    setSystemTime(new Date("2026-12-11T00:00:00Z"));
    const route = renderToStaticMarkup(<ProviderRouteEditor entries={entries} activeRoute={entries}
      models={[model]} visualMode={false} onChange={() => {}} />);
    expect(route).toContain("Retired Dec 11, 2026 (UTC) · Provider recommends OpenAI gpt-6-luna");
    expect(route).toContain("Unavailable for new games");
  } finally {
    setSystemTime();
  }
});

test("retired Meta Muse Spark 1.3 Contributor is unavailable in pickers and route editors", () => {
  const retired = inventory("meta-muse:muse-spark-1.3-contributor");
  const freeAuth = { account: { id: "user", roles: ["user"] } } as InfluenceAuthState;
  const freePicker = renderToStaticMarkup(<InfluenceAuthContext.Provider value={freeAuth}>
    <ModelPreferencePicker value="default" inventory={[]} onChange={() => {}} />
  </InfluenceAuthContext.Provider>);
  expect(freePicker).not.toContain("muse-spark-1.3-contributor");
  const savedPicker = renderToStaticMarkup(<InfluenceAuthContext.Provider value={freeAuth}>
    <ModelPreferencePicker value={{ catalogId: retired.catalogId }} inventory={[]} onChange={() => {}} />
  </InfluenceAuthContext.Provider>);
  expect(savedPicker).toContain("Retired Dec 16, 2026 (UTC) · Provider recommends Meta Muse Spark 1.3");
  expect(savedPicker).toContain("Unavailable for new games");
  const entries = [{ catalogId: retired.catalogId, uiId: "primary", reasoningPolicy: "action-policy" as const }];
  const route = renderToStaticMarkup(<ProviderRouteEditor entries={entries} activeRoute={entries}
    models={[retired]} visualMode={false} onChange={() => {}} />);
  expect(route).toContain("Retired Dec 16, 2026 (UTC) · Provider recommends Meta Muse Spark 1.3");
  expect(route).toContain("Unavailable for new games");
});

test("compact user-facing model picker hides provider pricing and internal catalog IDs even for admins", () => {
  const model = inventory("meta-muse:muse-ember-1.1");
  const html = renderToStaticMarkup(
    <InfluenceAuthContext.Provider value={auth}>
      <ModelPreferencePicker compact value={{ catalogId: model.catalogId }} inventory={[model]} onChange={() => {}} />
    </InfluenceAuthContext.Provider>,
  );
  expect(html).toContain(model.displayName);
  expect(html).not.toContain("Estimated provider cost");
  expect(html).not.toContain(model.catalogId);
});
