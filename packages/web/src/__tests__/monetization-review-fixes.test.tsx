import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MODEL_REASONING_POLICIES,
  modelCatalogEntryById,
} from "@influence/engine/model-catalog";
import type { ProviderModelInventoryEntry } from "@/lib/api";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import { ModelPreferencePicker } from "@/components/model-preference-picker";
import {
  formatLedgerBalanceAfter,
  formatLedgerSignedDelta,
} from "@/app/dashboard/billing/billing-content";
import type { CreditLedgerEntry } from "@/lib/billing-api";

function makeInventoryEntry(
  catalogId: string,
  overrides: Partial<ProviderModelInventoryEntry> = {},
): ProviderModelInventoryEntry {
  const model = modelCatalogEntryById(catalogId)!;
  return {
    ...model,
    catalogId,
    configured: true,
    available: true,
    experimental: model.evaluationStatus !== "game-ready",
    allowedReasoningPolicies: MODEL_REASONING_POLICIES.filter(
      (policy) =>
        policy === "action-policy" ||
        model.allowedReasoningEfforts.includes(policy),
    ),
    pricingTier: "free",
    entitled: true,
    notes: model.notes ?? null,
    ...overrides,
  };
}

describe("Codex review UI fixes (F-015, F-017)", () => {
  test("F-015: ModelPreferencePicker treats live server inventory as authoritative and does not reconstruct operator-only static Free models", () => {
    const ordinaryAuth = {
      account: { id: "ordinary-user", roles: ["user"] },
    } as InfluenceAuthState;
    const adminAuth = {
      account: { id: "admin-user", roles: ["admin"] },
    } as InfluenceAuthState;

    // Server omits google:gemini-4-hydrogen for ordinary users after admin reclassifies it to operator-only
    const ordinaryInventory = [makeInventoryEntry("openai:gpt-6-luna")];
    const adminInventory = [
      makeInventoryEntry("openai:gpt-6-luna"),
      makeInventoryEntry("google:gemini-4-hydrogen", {
        pricingTier: "operator",
        entitled: true,
      }),
    ];

    // Ordinary user with value="default" should NOT see google:gemini-4-hydrogen reconstructed from static list
    const ordinaryDefaultHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={ordinaryAuth}>
        <ModelPreferencePicker
          value="default"
          inventory={ordinaryInventory}
          onChange={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );
    expect(ordinaryDefaultHtml).not.toContain("gemini-4-hydrogen");

    // Ordinary user with google:gemini-4-hydrogen previously saved sees explicit unavailable notice
    const ordinarySavedHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={ordinaryAuth}>
        <ModelPreferencePicker
          value={{ catalogId: "google:gemini-4-hydrogen" }}
          inventory={ordinaryInventory}
          onChange={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );
    expect(ordinarySavedHtml).toContain(
      "This saved model is unavailable for new selections under current House policy.",
    );

    // Privileged user still sees google:gemini-4-hydrogen cleanly without unavailable warning
    const adminHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={adminAuth}>
        <ModelPreferencePicker
          value={{ catalogId: "google:gemini-4-hydrogen" }}
          inventory={adminInventory}
          onChange={() => {}}
        />
      </InfluenceAuthContext.Provider>,
    );
    expect(adminHtml).toContain("Gemini 4 Hydrogen");
    expect(adminHtml).not.toContain(
      "This saved model is unavailable for new selections under current House policy.",
    );
  });

  test("F-017: billing ledger formatters preserve fractional split debits, sub-credit Studio charges, and unknown pre-0220 snapshots", () => {
    // 1 cr split debit: -500 mCr monthly / -500 mCr purchased
    expect(formatLedgerSignedDelta(-500, 0)).toBe("-0.5 cr");
    expect(formatLedgerSignedDelta(-500, 0)).toBe("-0.5 cr");

    // Sub-credit Studio debit: -250 mCr
    expect(formatLedgerSignedDelta(-250, 0)).toBe("-0.25 cr");
    expect(formatLedgerSignedDelta(1_900_000, 1900)).toBe("+1,900 cr");

    // Pre-0220 historical Studio entry with null bucket & balance snapshots -> "—" (never invents 0 cr)
    const pre0220Entry: CreditLedgerEntry = {
      id: "legacy-studio-1",
      entryType: "debit",
      operationKind: "visual_scene",
      monthlyDelta: 0,
      purchasedDelta: 0,
      monthlyDeltaMillicredits: null,
      purchasedDeltaMillicredits: null,
      billedMillicredits: 1_250,
      monthlyBalanceAfter: 0,
      purchasedGrantAfter: 0,
      grantBalanceAfterMillicredits: null,
      purchasedBalanceAfterMillicredits: null,
      referenceId: "scene-1",
      description: "Visual scene generation (1.25 cr)",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    expect(
      formatLedgerSignedDelta(
        pre0220Entry.monthlyDeltaMillicredits,
        pre0220Entry.monthlyDelta,
      ),
    ).toBe("—");
    expect(
      formatLedgerSignedDelta(
        pre0220Entry.purchasedDeltaMillicredits,
        pre0220Entry.purchasedDelta,
      ),
    ).toBe("—");
    expect(formatLedgerBalanceAfter(pre0220Entry)).toBe("—");

    // Exact millicredit balance after (1,500 mCr grant + 250 mCr purchased = 1.75 cr)
    const modernEntry: CreditLedgerEntry = {
      ...pre0220Entry,
      id: "modern-studio-1",
      monthlyDeltaMillicredits: -500,
      purchasedDeltaMillicredits: -500,
      grantBalanceAfterMillicredits: 1_500,
      purchasedBalanceAfterMillicredits: 250,
    };
    expect(formatLedgerBalanceAfter(modernEntry)).toBe("1.75 cr");

    // Admin telemetry entry
    expect(
      formatLedgerBalanceAfter({
        ...pre0220Entry,
        entryType: "admin_telemetry",
      }),
    ).toBe("Admin metered");
  });

  test("F-016: AdminModelsPanel saving chains or categories preserves unsaved edits and dirty state in the other section", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/admin/models" });
          for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLSelectElement", "HTMLInputElement", "Element", "Node", "Event"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          let savedPolicy = {
            codeDefaultManifest: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
            effective: {
              globalDefault: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
              influenceDefault: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
              influenceHouse: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
              werewolfDefault: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
              werewolfHouse: [{ catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" }],
            },
            overrides: {
              defaultManifest: null,
              influenceManifest: null,
              influenceHouseManifest: null,
              werewolfManifest: null,
              werewolfHouseManifest: null,
            },
            tierOverrides: {},
            models: [
              {
                catalogId: "openai:gpt-6.1-terra",
                providerProfileId: "openai",
                modelId: "gpt-6.1-terra",
                displayName: "OpenAI GPT-6.1 Terra",
                defaultTier: "pro_included",
                effectiveTier: "pro_included",
                defaultFrontierAnchorCredits: null,
                effectiveFrontierAnchorCredits: null,
                isOverridden: false,
                frontierSeatCredits: null,
              },
            ],
            updatedAt: null,
            updatedBy: null,
          };

          mock.module("@/lib/model-policy-api", () => ({
            getAdminModelPolicy: async () => structuredClone(savedPolicy),
            updateAdminModelPolicy: async (patch) => {
              if (patch.tierOverrides !== undefined) {
                savedPolicy = { ...savedPolicy, tierOverrides: patch.tierOverrides };
              }
              if (patch.influenceManifest !== undefined) {
                savedPolicy = {
                  ...savedPolicy,
                  overrides: { ...savedPolicy.overrides, influenceManifest: patch.influenceManifest },
                  effective: {
                    ...savedPolicy.effective,
                    influenceDefault: patch.influenceManifest ?? savedPolicy.effective.globalDefault,
                  },
                };
              }
              return structuredClone(savedPolicy);
            },
            resetAdminModelPolicy: async () => structuredClone(savedPolicy),
          }));

          const realApi = await import("@/lib/api");
          mock.module("@/lib/api", () => ({
            ...realApi,
            getProviderModels: async () => ({ models: [], cutoffs: {} }),
          }));

          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
          const { AdminModelsPanel } = await import("./src/app/admin/admin-models-panel");

          const view = render(createElement(AdminModelsPanel));
          await waitFor(() => assert.ok(view.queryByText("Default model & fallback chains")));

          // 1. Edit BOTH sections: customize Influence override (chainsDirty) AND change Terra tier to free (tiersDirty)
          fireEvent.click(view.getAllByText("Customize override")[0]);
          const tierSelect = view.getByLabelText("Category for OpenAI GPT-6.1 Terra");
          fireEvent.change(tierSelect, { target: { value: "free" } });

          assert.ok(view.getByText("Save chains"));
          assert.ok(view.getByText("Save categories"));

          // 2. Save ONLY chains -> categories draft & dirty indicator MUST survive!
          fireEvent.click(view.getByText("Save chains"));
          await waitFor(() => assert.ok(view.queryByText("Chains saved")));
          assert.equal(view.getByLabelText("Category for OpenAI GPT-6.1 Terra").value, "free");
          assert.ok(view.getByText("Save categories"));

          // 3. Now edit chains again (Use inherited -> chainsDirty) and save ONLY categories -> chains dirty state MUST survive!
          fireEvent.click(view.getByText("Use inherited"));
          assert.ok(view.getByText("Save chains"));
          fireEvent.click(view.getByText("Save categories"));
          await waitFor(() => assert.ok(view.queryByText("Categories saved")));
          assert.ok(view.getByText("Save chains"));

          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `F-016 subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });
});
