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
  formatExactMillicredits,
  formatLedgerBalanceAfter,
  formatLedgerSignedDelta,
  formatLedgerSplitDeltas,
  resolveWalletDisplayBalances,
} from "@/app/dashboard/billing/billing-content";
import { quoteFrontierSeatCredits } from "@influence/engine/game-model-routing";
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

    // F-015 (reopened): When inventory is omitted (initial loading state), static Free/Pro/Frontier models
    // are NOT reconstructed or enabled; loading notice is displayed instead.
    const loadingHtml = renderToStaticMarkup(
      <InfluenceAuthContext.Provider value={ordinaryAuth}>
        <ModelPreferencePicker value="default" onChange={() => {}} />
      </InfluenceAuthContext.Provider>,
    );
    expect(loadingHtml).toContain("Loading live model availability");
    expect(loadingHtml).not.toContain("gemini-4-hydrogen");
    expect(loadingHtml).not.toContain("claude-opus-5-5");
  });

  test("F-017 & F-020: ledger formats balances and deltas to nearest whole credit (never showing 0 cr for non-zero debits) and anchor 41 quotes 35 cr for 8p Influence without double rounding", () => {
    // Legacy sub-credit and fractional millicredit debits round to nearest whole credit (min 1 cr for non-zero deltas)
    expect(formatLedgerSignedDelta(-500, 0)).toBe("-1 cr");
    expect(formatLedgerSignedDelta(-999, 0)).toBe("-1 cr");
    expect(formatLedgerSignedDelta(-1_001, 0)).toBe("-1 cr");
    expect(formatLedgerSignedDelta(-73_512, -74)).toBe("-74 cr");
    expect(formatLedgerSignedDelta(-69_240, -69)).toBe("-69 cr");
    expect(formatExactMillicredits(1_234)).toBe("1 cr");
    expect(formatExactMillicredits(1_534_248)).toBe("1,534 cr");
    // Tiny legacy sub-credit debit never renders as "-0 cr"
    expect(formatLedgerSignedDelta(-250, 0)).toBe("-1 cr");
    expect(formatLedgerSignedDelta(1_900_000, 1900)).toBe("+1,900 cr");

    // F-020: Exact unrounded anchor 41 produces 35 cr for 8p Influence (not 30 cr from rounded influence10p = 40)
    expect(
      quoteFrontierSeatCredits({
        catalogId: "meta-muse:muse-ember-1.1",
        gameKind: "influence",
        playerCount: 8,
        overrides: {
          "meta-muse:muse-ember-1.1": { tier: "frontier", frontierAnchorCredits: 41 },
        },
      }),
    ).toBe(35);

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

    // Nearest whole-credit balance after (1,500 mCr grant + 250 mCr purchased = 1,750 mCr -> "2 cr")
    const modernEntry: CreditLedgerEntry = {
      ...pre0220Entry,
      id: "modern-studio-1",
      monthlyDeltaMillicredits: -500,
      purchasedDeltaMillicredits: -500,
      grantBalanceAfterMillicredits: 1_500,
      purchasedBalanceAfterMillicredits: 250,
    };
    expect(formatLedgerBalanceAfter(modernEntry)).toBe("2 cr");

    // F-002: Split debit (-500 mCr monthly + -500 mCr purchased = -1,000 mCr total) displays as -1 cr total (never -2 cr)
    expect(formatLedgerSplitDeltas(modernEntry)).toEqual({
      monthly: "-1 cr",
      purchased: "—",
    });
    expect(
      formatLedgerSplitDeltas({
        ...modernEntry,
        monthlyDeltaMillicredits: -20_400,
        purchasedDeltaMillicredits: -6_600,
      }),
    ).toEqual({
      monthly: "-20 cr",
      purchased: "-7 cr",
    });
    expect(formatLedgerSplitDeltas(pre0220Entry)).toEqual({
      monthly: "—",
      purchased: "—",
    });

    // F-008: Display wallet balances round exact millicredits to nearest whole credit matching ledger Balance After
    expect(
      resolveWalletDisplayBalances({
        monthlyBalance: 1,
        purchasedGrant: 0,
        totalCredits: 1,
        heldCredits: 0,
        monthlyAllowanceCap: 0,
        grantMillicredits: 1_534,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        availableMillicredits: 1_534,
        updatedAt: null,
        recentEntries: [],
      }),
    ).toEqual({
      totalCredits: 2,
      monthlyBalance: 2,
      purchasedGrant: 0,
      heldCredits: 0,
    });
    // Sub-0.5 cr legacy dust displays as 0 cr across total and buckets
    expect(
      resolveWalletDisplayBalances({
        monthlyBalance: 0,
        purchasedGrant: 0,
        totalCredits: 0,
        heldCredits: 0,
        monthlyAllowanceCap: 0,
        grantMillicredits: 200,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        availableMillicredits: 200,
        updatedAt: null,
        recentEntries: [],
      }),
    ).toEqual({
      totalCredits: 0,
      monthlyBalance: 0,
      purchasedGrant: 0,
      heldCredits: 0,
    });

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

  test("F-015 & F-008 & F-020: ModelPreferencePicker error+Retry blocks static fallback and AgentSelector blocks submit while pricing loads and submits exact anchor-41 quote", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games/lobby-1" });
          for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLSelectElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "Event", "getComputedStyle"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          let inventoryCalls = 0;
          let resolveInventory;
          const realApi = await import("@/lib/api");
          const fakeAgent = {
            id: "agent-frontier-1",
            name: "Vex",
            personality: "Calm",
            strategyStyle: "Sharp",
            personaKey: "strategist",
            avatarUrl: "/avatar.png",
            fullBodyReferenceUrl: "/full.png",
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
            gamesPlayed: 0,
            gamesWon: 0,
          };

          const stableRouter = { push: () => {}, replace: () => {} };
          mock.module("next/navigation", () => ({
            useRouter: () => stableRouter,
            usePathname: () => "/games/lobby-1",
            useSearchParams: () => new URLSearchParams(),
          }));
          mock.module("@/lib/api", () => ({
            ...realApi,
            getAuthToken: () => "tok-test",
            listAgents: async () => [fakeAgent],
            getProviderModels: async () => {
              inventoryCalls += 1;
              if (inventoryCalls === 1) {
                throw new Error("inventory offline");
              }
              return await new Promise((resolve) => {
                resolveInventory = () =>
                  resolve({
                    models: [
                      {
                        catalogId: "meta-muse:muse-ember-1.1",
                        providerProfileId: "meta-muse",
                        modelId: "muse-ember-1.1",
                        displayName: "Meta Muse Ember 1.1",
                        configured: true,
                        available: true,
                        experimental: false,
                        allowedReasoningPolicies: ["medium"],
                        pricingTier: "frontier",
                        frontierAnchorCredits: 41,
                        entitled: true,
                        notes: null,
                      },
                    ],
                    cutoffs: {},
                  });
              });
            },
          }));

          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
          const { InfluenceAuthContext } = await import("@/hooks/use-auth");
          const { ModelPreferencePicker } = await import("@/components/model-preference-picker");
          const { AgentSelector } = await import("@/components/casting/agent-selector");

          // 1. ModelPreferencePicker: initial fetch error MUST NOT enable static models and MUST offer Retry
          const pickerChanges = [];
          const pickerView = render(
            createElement(
              InfluenceAuthContext.Provider,
              { value: { account: { id: "u1", roles: ["user"] } } },
              createElement(ModelPreferencePicker, {
                value: "default",
                onChange: (val, meta) => pickerChanges.push({ val, meta }),
              }),
            ),
          );
          await waitFor(() => assert.ok(pickerView.queryByText(/Could not load live model policy/i)));
          assert.equal(pickerView.queryByText(/Gemini 4 Hydrogen/i), null);
          assert.equal(pickerView.queryByText(/Claude Opus/i), null);

          // Clicking Retry triggers a second live fetch; once resolved, exact anchor 41 is passed via onChange
          fireEvent.click(pickerView.getByText("Retry"));
          await waitFor(() => assert.ok(resolveInventory));
          resolveInventory();
          await waitFor(() => assert.equal(pickerView.queryByText(/Could not load live model policy/i), null));
          fireEvent.click(pickerView.getByLabelText("Open model choices"));
          await waitFor(() => assert.ok(pickerView.queryByText(/Meta Muse Ember 1.1/i)));
          fireEvent.mouseDown(pickerView.getByText(/Meta Muse Ember 1.1/i));
          fireEvent.click(pickerView.getByText(/Meta Muse Ember 1.1/i));
          assert.equal(pickerChanges.at(-1)?.meta?.acceptedMaxFrontierAnchor, 41);
          cleanup();

          // 2. AgentSelector: blocks submit while pricing is loading, then displays & submits 35 cr (exact anchor 41 on 8p Influence)
          resolveInventory = null;
          const selections = [];
          const selectorView = render(
            createElement(AgentSelector, {
              description: "Pick an agent",
              createHref: "/create",
              onClose: () => {},
              onSelect: async (agent, opts) => {
                selections.push({ agentId: agent.id, opts });
              },
              gameKind: "influence",
              playerCount: 8,
              submitLabel: "Join",
              pendingLabel: "Joining",
              intent: { flow: "join_game", gameId: "g-1" },
            }),
          );
          await waitFor(() => assert.ok(selectorView.queryByText(/Checking live model pricing/i)));
          const submitBtn = selectorView.container.querySelector("button.agent-selector-submit");
          assert.equal(submitBtn.disabled, true);
          await waitFor(() => assert.ok(resolveInventory));
          resolveInventory();
          await waitFor(() => assert.ok(selectorView.queryByText(/35 cr reserved on join/i)));
          assert.equal(submitBtn.disabled, false);
          fireEvent.click(submitBtn);
          await waitFor(() => assert.equal(selections.length, 1));
          assert.equal(selections[0].opts.acceptedMaxFrontierCredits, 35);
          cleanup();

          // 3. AgentSelector: insufficient credits (F-009) uses real ApiError positional args + proves server payload precedence (45 cr / 12 cr vs local 35 cr) + native cancel/Escape (F-006) + wallet refresh (F-005) + default-model retry persistence (F-011)
          resolveInventory = null;
          const fallbackSelections = [];
          let paidSelectCalls = 0;
          let failFirstDefault = true;
          let closeCount = 0;
          const { ApiError } = await import("@/lib/api");
          let walletMockBalance = 100;
          let holdWalletPromise = null;
          let resolveDelayedWallet = null;
          mock.module("@/lib/billing-api", () => ({
            getUserBillingWallet: async () => {
              if (holdWalletPromise) {
                return await new Promise((resolve) => {
                  resolveDelayedWallet = () =>
                    resolve({ wallet: { totalCredits: walletMockBalance } });
                });
              }
              return { wallet: { totalCredits: walletMockBalance } };
            },
          }));
          holdWalletPromise = true;
          const brokeView = render(
            createElement(AgentSelector, {
              description: "Pick an agent",
              createHref: "/create",
              onClose: () => {
                closeCount += 1;
              },
              onSelect: async (agent, opts) => {
                if (!opts?.useDefaultModel) {
                  paidSelectCalls += 1;
                  throw new ApiError(
                    402,
                    "Insufficient credits",
                    "insufficient_credits",
                    undefined,
                    { code: "insufficient_credits", requiredCredits: 45, availableCredits: 12 },
                  );
                }
                if (failFirstDefault) {
                  failFirstDefault = false;
                  throw new Error("Transient default join failure");
                }
                fallbackSelections.push({ agentId: agent.id, opts });
              },
              gameKind: "influence",
              playerCount: 8,
              submitLabel: "Join",
              pendingLabel: "Joining",
              intent: { flow: "join_game", gameId: "g-2" },
            }),
          );
          await waitFor(() => assert.ok(resolveInventory));
          resolveInventory();
          await waitFor(() => assert.ok(brokeView.queryByText(/35 cr reserved on join/i)));
          fireEvent.click(brokeView.container.querySelector("button.agent-selector-submit"));
          await waitFor(() => assert.ok(brokeView.queryByRole("alertdialog", { name: /Not enough credits for this Frontier model/i })));
          assert.equal(paidSelectCalls, 1);
          // Proves server-provided 45 cr / 12 cr took precedence over local 35 cr / 0 cr (F-009)!
          const { within } = await import("@testing-library/react");
          const alertDialog = brokeView.getByRole("alertdialog");
          assert.ok(within(alertDialog).queryByText(/45 cr/i));
          assert.ok(within(alertDialog).queryByText(/12 cr/i));
          assert.ok(within(alertDialog).queryByRole("link", { name: /Buy Credits/i }));
          // Focus moved into recovery control (F-006)
          const defaultBtn = brokeView.getByRole("button", { name: /Join with room default/i });
          assert.equal(document.activeElement, defaultBtn);
          // Delayed initial wallet response arriving AFTER 402 MUST NOT overwrite 12 cr in dialog OR footer (F-005)!
          walletMockBalance = 100;
          if (resolveDelayedWallet) resolveDelayedWallet();
          await new Promise((r) => setTimeout(r, 20));
          assert.ok(within(brokeView.getByRole("alertdialog")).queryByText(/12 cr/i));
          assert.ok(brokeView.queryByText(/you have 12 cr/i));
          // Native <dialog> cancel event (Escape) dismisses ONLY the warning, keeping the picker open (F-006)
          const nativeDialog = brokeView.container.querySelector("dialog.agent-selector");
          fireEvent(nativeDialog, new Event("cancel", { cancelable: true }));
          await waitFor(() => assert.equal(brokeView.queryByRole("alertdialog"), null));
          assert.equal(closeCount, 0);
          assert.equal(fallbackSelections.length, 0);
          // Top-up test (F-005): cached wallet is 12 cr, top up to 100 cr without remounting -> retry reaches server (paidSelectCalls === 2)!
          holdWalletPromise = false;
          walletMockBalance = 100;
          fireEvent.click(brokeView.container.querySelector("button.agent-selector-submit"));
          await waitFor(() => assert.equal(paidSelectCalls, 2));
          await waitFor(() => assert.ok(brokeView.queryByRole("alertdialog")));
          // F-011: choose room default -> first attempt fails transiently -> wallet topped up to 100 -> clicking submit MUST STILL send useDefaultModel=true & acceptedMaxFrontierCredits=0!
          fireEvent.click(brokeView.getByRole("button", { name: /Join with room default/i }));
          await waitFor(() => assert.ok(brokeView.queryByText(/Transient default join failure/i)));
          walletMockBalance = 100;
          fireEvent.click(brokeView.container.querySelector("button.agent-selector-submit"));
          await waitFor(() => assert.equal(fallbackSelections.length, 1));
          assert.equal(paidSelectCalls, 2);
          assert.equal(fallbackSelections[0].opts.useDefaultModel, true);
          assert.equal(fallbackSelections[0].opts.acceptedMaxFrontierCredits, 0);
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `F-015/F-008/F-020 subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });

  test("F-025: same-model Frontier reauthorization in AgentForm submits both modelPreference and acceptedMaxFrontierAnchor, and buildRecoveredUpdate preserves acceptedMaxFrontierAnchor", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/dashboard/agents/agent-f025/edit" });
          for (const name of [
            "window",
            "document",
            "navigator",
            "localStorage",
            "sessionStorage",
            "HTMLElement",
            "HTMLSelectElement",
            "HTMLInputElement",
            "HTMLButtonElement",
            "Element",
            "Node",
            "Event",
            "InputEvent",
            "ResizeObserver",
          ]) {
            Object.defineProperty(globalThis, name, {
              configurable: true,
              value: name === "window" ? dom : dom[name],
            });
          }
          for (const fn of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
            Object.defineProperty(globalThis, fn, {
              configurable: true,
              value: dom[fn].bind(dom),
            });
          }

          const realApi = await import("@/lib/api");
          mock.module("@/lib/api", () => ({
            ...realApi,
            getAuthToken: () => "tok-f025",
            getProviderModels: async () => ({
              models: [
                {
                  catalogId: "meta-muse:muse-ember-1.1",
                  providerProfileId: "meta-muse",
                  modelId: "muse-ember-1.1",
                  displayName: "Meta Muse Ember 1.1",
                  configured: true,
                  available: true,
                  experimental: false,
                  allowedReasoningPolicies: ["medium"],
                  pricingTier: "frontier",
                  frontierAnchorCredits: 75,
                  entitled: true,
                  notes: null,
                },
              ],
              cutoffs: {},
            }),
          }));

          globalThis.fetch = async (input) => {
            const url = String(input);
            if (url.endsWith("/voice")) {
              return Response.json({ assignment: { voiceId: null }, voices: [] });
            }
            if (url.includes("/api/agent-profiles/drafts/")) {
              return Response.json(null);
            }
            if (url.includes("/api/agent-profiles/generations")) {
              return Response.json({ generations: [] });
            }
            return Response.json({});
          };

          // 1. buildRecoveredUpdate preserves acceptedMaxFrontierAnchor alongside modelPreference
          const { buildRecoveredUpdate } = await import("./src/app/dashboard/agents/agent-create-content");
          const baseParams = {
            name: "Vex",
            personality: "Calm",
            gender: "female",
            modelPreference: "default",
          };
          const localWithFrontier = {
            ...baseParams,
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
            acceptedMaxFrontierAnchor: 75,
          };
          const remoteAgent = {
            id: "agent-f025",
            name: "Vex",
            personality: "Calm",
            gender: "female",
            modelPreference: "default",
            voiceId: null,
            backstory: "",
            strategyStyle: "",
            werewolfStrategyStyle: "",
            personaKey: "strategic",
            avatarUrl: "",
            performanceInstructions: "",
            fullBodyReferenceUrl: null,
            visualDesign: null,
            portraitCrop: null,
            headPosition: null,
          };
          const recoveredChanged = buildRecoveredUpdate(baseParams, localWithFrontier, remoteAgent);
          assert.deepEqual(recoveredChanged.modelPreference, { catalogId: "meta-muse:muse-ember-1.1" });
          assert.equal(recoveredChanged.acceptedMaxFrontierAnchor, 75);

          const recoveredSameModelReauth = buildRecoveredUpdate(
            {
              ...baseParams,
              modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
              acceptedMaxFrontierAnchor: 0,
            },
            localWithFrontier,
            {
              ...remoteAgent,
              modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
            },
          );
          assert.deepEqual(recoveredSameModelReauth.modelPreference, { catalogId: "meta-muse:muse-ember-1.1" });
          assert.equal(recoveredSameModelReauth.acceptedMaxFrontierAnchor, 75);

          // 2. AgentForm edit mode: re-selecting the SAME Frontier model enables Review/Save and submits both fields
          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
          const { InfluenceAuthContext } = await import("@/hooks/use-auth");
          const { AgentForm } = await import("./src/app/dashboard/agents/agent-form");

          const submittedPayloads = [];
          const savedInitial = {
            ...remoteAgent,
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
          };

          const view = render(
            createElement(
              InfluenceAuthContext.Provider,
              { value: { account: { id: "u-f025", roles: ["user"] }, authenticated: true, ready: true } },
              createElement(AgentForm, {
                initial: savedInitial,
                draftScope: "edit:agent-f025",
                onCancel: () => {},
                onSubmit: async (params) => {
                  submittedPayloads.push(params);
                },
              }),
            ),
          );

          // Wait for ModelPreferencePicker live inventory & open model choices
          await waitFor(() => assert.ok(view.queryByLabelText("Open model choices")));
          fireEvent.click(view.getByLabelText("Open model choices"));
          await waitFor(() => assert.ok(view.queryByText(/Meta Muse Ember 1.1/i)));
          // Re-select the EXACT SAME Frontier model to reauthorize at live anchor 75
          fireEvent.mouseDown(view.getByText(/Meta Muse Ember 1.1/i));
          fireEvent.click(view.getByText(/Meta Muse Ember 1.1/i));

          // Review button should now be enabled because modelAuthorizationTouched marks the form dirty
          await waitFor(() => {
            const reviewBtn = view.getByRole("button", { name: /^Review$/i });
            assert.equal(reviewBtn.disabled, false);
          });
          fireEvent.click(view.getByRole("button", { name: /^Review$/i }));

          // Confirm save in the Review dialog
          await waitFor(() => {
            const saveButtons = view.getAllByRole("button", { name: /Save/i });
            assert.ok(saveButtons.some((btn) => !btn.disabled));
          });
          const confirmSave = view
            .getAllByRole("button", { name: /Save/i })
            .find((btn) => !btn.disabled);
          fireEvent.click(confirmSave);

          await waitFor(() => assert.equal(submittedPayloads.length, 1));
          assert.deepEqual(submittedPayloads[0].modelPreference, {
            catalogId: "meta-muse:muse-ember-1.1",
          });
          assert.equal(submittedPayloads[0].acceptedMaxFrontierAnchor, 75);
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `F-025 subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });

  test("PricingContent opens in-place sign-in when a signed-out shopper clicks Subscribe or Buy Pack", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/pricing" });
          for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          let walletCalls = 0;
          const realBillingApi = await import("@/lib/billing-api");
          mock.module("@/lib/billing-api", () => ({
            ...realBillingApi,
            getPublicBillingCatalog: async () => ({
              stripeConfigured: true,
              stripeMode: "test",
              items: [],
            }),
            getUserBillingWallet: async () => {
              walletCalls += 1;
              if (walletCalls === 1) {
                return {
                  stripeConfigured: true,
                  stripeMode: "test",
                  hasBillingCustomer: true,
                  entitlements: { gameMasterActive: true, planId: "game_master" },
                  rosterQuota: {
                    activeCount: 1,
                    limit: 10,
                    remaining: 9,
                    canCreate: true,
                    unlimited: false,
                    planId: "game_master",
                    grandfatheredOverLimit: false,
                  },
                  subscription: null,
                  wallet: {
                    monthlyBalance: 1900,
                    purchasedGrant: 10445,
                    totalCredits: 12345,
                    monthlyAllowanceCap: 3800,
                    updatedAt: null,
                    recentEntries: [],
                  },
                  catalog: [],
                  recentCheckouts: [],
                };
              }
              throw new Error("wallet fetch failed for account B");
            },
          }));

          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup } = await import("@testing-library/react");
          const { InfluenceAuthContext } = await import("@/hooks/use-auth");
          const { PricingContent } = await import("./src/app/(site)/pricing/pricing-content");

          let openSignInCalls = 0;
          const openSignIn = () => {
            openSignInCalls += 1;
          };
          const view = render(
            createElement(
              InfluenceAuthContext.Provider,
              {
                value: {
                  ready: true,
                  authenticated: false,
                  account: null,
                  openSignIn,
                },
              },
              createElement(PricingContent),
            ),
          );

          fireEvent.click(view.getByRole("button", { name: /Get Game Master Pass/i }));
          assert.equal(openSignInCalls, 1);

          fireEvent.click(view.getAllByRole("button", { name: /Sign in to buy/i })[0]);
          assert.equal(openSignInCalls, 2);

          // Sign in as Account A -> loads 12,345 credits & Game Master Active
          view.rerender(
            createElement(
              InfluenceAuthContext.Provider,
              {
                value: {
                  ready: true,
                  authenticated: true,
                  account: { id: "acct-a", roles: ["user"] },
                  openSignIn,
                },
              },
              createElement(PricingContent),
            ),
          );
          await waitFor(() => assert.ok(view.queryByText(/12,345 credits/i)));
          assert.ok(view.queryByText(/Game Master Active/i));

          // Sign out -> hides Account A balance
          view.rerender(
            createElement(
              InfluenceAuthContext.Provider,
              {
                value: {
                  ready: true,
                  authenticated: false,
                  account: null,
                  openSignIn,
                },
              },
              createElement(PricingContent),
            ),
          );
          assert.equal(view.queryByText(/12,345 credits/i), null);

          // Sign in as Account B whose wallet request fails -> MUST NOT leak Account A's 12,345 cr or Game Master badge!
          view.rerender(
            createElement(
              InfluenceAuthContext.Provider,
              {
                value: {
                  ready: true,
                  authenticated: true,
                  account: { id: "acct-b", roles: ["user"] },
                  openSignIn,
                },
              },
              createElement(PricingContent),
            ),
          );
          await waitFor(() => assert.equal(walletCalls, 2));
          assert.equal(view.queryByText(/12,345 credits/i), null);
          assert.equal(view.queryByText(/Game Master Active/i), null);

          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `PricingContent sign-in subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });

  test("Codex R1 fixes (F-002, F-006): AgentEntryPreparation persists room-default selection across failed retries and provides accessible Cancel/Escape alertdialog", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import assert from "node:assert/strict";
          import { mock } from "bun:test";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/dashboard/agents/agent-prep-1/prepare" });
          for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "KeyboardEvent", "requestAnimationFrame"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          const { createElement } = await import("react");
          const { render, fireEvent, waitFor, cleanup, within } = await import("@testing-library/react");

          const joinCalls = [];
          let joinAttempt = 0;

          mock.module("next/navigation", () => ({
            useRouter: () => ({ push: () => {}, replace: () => {} }),
            usePathname: () => "/dashboard/agents/agent-prep-1/prepare",
            useSearchParams: () => new URLSearchParams(),
          }));
          mock.module("next/link", () => ({
            default: ({ href, children, ...props }) => createElement("a", { href, ...props }, children),
          }));
          const realApi = await import("@/lib/api");
          mock.module("@/lib/api", () => {
            return {
              ...realApi,
              clearAgentEntryIntent: async () => ({}),
              getAgent: async () => ({
                id: "agent-prep-1",
                name: "PrepNeon",
                personaKey: "strategic",
                avatarUrl: "/avatars/head.png",
                fullBodyReferenceUrl: "/avatars/full.png",
                portraitCropConfirmed: true,
                modelPreference: { catalogId: "google:gemini-4-neon" },
                contentRevisionId: "rev-1",
                ownerContent: { reviewState: "accepted", availability: "active" },
              }),
              getGameEntry: async () => ({
                id: "game-prep-1",
                slug: "game-prep-1",
                gameKind: "influence",
              }),
              getGame: async () => ({
                id: "game-prep-1",
                slug: "game-prep-1",
                status: "waiting",
                playerCount: 6,
                players: [],
              }),
              getProviderModels: async () => ({
                models: [
                  {
                    catalogId: "google:gemini-4-neon",
                    pricingTier: "frontier",
                    frontierAnchorCredits: 50,
                  },
                ],
                entitlements: { privileged: false },
              }),
              joinFreeQueue: async () => ({}),
              joinGame: async (_gameId, body) => {
                joinCalls.push(body);
                joinAttempt += 1;
                if (!body?.useDefaultModel) {
                  throw new realApi.ApiError(
                    402,
                    "Insufficient credits",
                    "insufficient_credits",
                    undefined,
                    { code: "insufficient_credits", requiredCredits: 30, availableCredits: 5 },
                  );
                }
                if (joinCalls.filter((c) => c?.useDefaultModel).length === 1) {
                  throw new Error("Temporary network hiccup");
                }
                return { playerId: "seat-ok" };
              },
              listSeasons: async () => [],
              updateAgent: async () => ({}),
            };
          });
          mock.module("@/lib/game-entry", () => ({
            getGameEntry: async () => ({
              id: "game-prep-1",
              slug: "game-prep-1",
              gameKind: "influence",
            }),
          }));
          mock.module("@/lib/werewolf-api", () => ({
            getWerewolfLobby: async () => { throw new Error("not werewolf"); },
            joinWerewolfLobby: async () => ({ playerId: "ww-ok" }),
          }));

          const { AgentEntryPreparation } = await import("@/app/dashboard/agents/agent-entry-preparation");
          const view = render(
            createElement(AgentEntryPreparation, {
              agentId: "agent-prep-1",
              intent: { flow: "join_game", gameId: "game-prep-1" },
            }),
          );

          await waitFor(() => assert.ok(view.queryByRole("button", { name: /Reserve 30 cr & join/i })));
          // 1. First click triggers 402 -> accessible named alertdialog with focus moved inside (F-006)
          fireEvent.click(view.getByRole("button", { name: /Reserve 30 cr & join/i }));
          await waitFor(() =>
            assert.ok(view.queryByRole("alertdialog", { name: /Not enough credits for this Frontier model/i })),
          );
          const prepDialog = view.getByRole("alertdialog");
          assert.ok(within(prepDialog).queryByText(/30 cr/i));
          assert.ok(within(prepDialog).queryByText(/5 cr/i));
          const defaultBtn = within(prepDialog).getByRole("button", { name: /Join with room default/i });
          assert.equal(document.activeElement, defaultBtn);

          // 2. Cancel button dismisses warning without calling joinGame again (F-006)
          fireEvent.click(view.getByRole("button", { name: /^Cancel$/i }));
          await waitFor(() => assert.equal(view.queryByRole("alertdialog"), null));
          assert.equal(joinCalls.length, 1);

          // 3. Re-trigger 402, choose "Join with room default (0 cr)" -> first default attempt fails transiently
          fireEvent.click(view.getByRole("button", { name: /Reserve 30 cr & join/i }));
          await waitFor(() => assert.ok(view.queryByRole("alertdialog")));
          fireEvent.click(view.getByRole("button", { name: /Join with room default/i }));
          await waitFor(() => assert.ok(view.queryByText(/We couldn’t confirm entry/i)));
          assert.equal(joinCalls.length, 3);
          assert.equal(joinCalls[2].useDefaultModel, true);
          assert.equal(joinCalls[2].acceptedMaxFrontierCredits, 0);

          // 4. Retrying after failed free-model join MUST KEEP useDefaultModel=true & acceptedMaxFrontierCredits=0 (F-002)!
          fireEvent.click(view.getByRole("button", { name: /Retry with room default/i }));
          await waitFor(() => assert.equal(joinCalls.length, 4));
          assert.equal(joinCalls[3].useDefaultModel, true);
          assert.equal(joinCalls[3].acceptedMaxFrontierCredits, 0);
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `AgentEntryPreparation subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });

  test("Dashboard hero shows non-link credit balance readout only when credits > 0 or Game Master Pass is active, and isolates across account switches", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import assert from "node:assert/strict";
          import { mock } from "bun:test";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/dashboard" });
          for (const name of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          const { createContext, createElement } = await import("react");
          const { render, waitFor, cleanup } = await import("@testing-library/react");

          let currentAccount = { id: "acct-free", roles: ["user"] };
          let currentAuthenticated = true;
          let walletHandler = async () => ({
            wallet: { totalCredits: 0, monthlyBalance: 0, purchasedGrant: 0 },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          let walletCalls = 0;

          mock.module("next/navigation", () => ({
            useRouter: () => ({ push: () => {}, replace: () => {} }),
            useSearchParams: () => new URLSearchParams(),
          }));
          mock.module("next/link", () => ({
            default: ({ href, children, ...props }) => createElement("a", { href, ...props }, children),
          }));
          const MockAuthContext = createContext(null);
          mock.module("@/hooks/use-auth", () => ({
            InfluenceAuthContext: MockAuthContext,
            useAuth: () => ({ account: currentAccount, authenticated: currentAuthenticated }),
          }));
          mock.module("@/hooks/use-permissions", () => ({
            usePermissions: () => ({ hasPermission: () => false }),
          }));
          mock.module("@/app/providers", () => ({
            useAuthenticatedPublicIdentity: () => ({
              displayName: "PaidPlayer",
              handle: "paid",
              publicIdentityOnboarding: { state: "complete" },
            }),
          }));
          mock.module("@/components/cta/house-next-action-ui", () => ({
            HouseNextActionSlot: () => null,
          }));
          mock.module("@/app/dashboard/use-dashboard-history", () => ({
            useDashboardHistory: () => ({
              entries: [
                {
                  gameId: "g-hist-1",
                  slug: "g-hist-1",
                  gameKind: "werewolf",
                  status: "completed",
                  title: "Moonlit Village",
                  episodeNumber: 1,
                  playedAt: "2026-12-22T00:00:00.000Z",
                  agentName: "Lyra",
                  placement: "winner",
                  mediaProduction: {
                    visualsReady: false,
                    visualsActive: false,
                    audioReady: false,
                    audioActive: false,
                  },
                },
              ],
              loading: false,
              error: null,
              kind: "all",
              page: 0,
              nextCursor: null,
              hasAnyHistory: true,
              setKind: () => {},
              previous: () => {},
              next: () => {},
              retry: () => {},
              reload: () => {},
            }),
          }));
          const realApi = await import("@/lib/api");
          mock.module("@/lib/api", () => ({
            ...realApi,
            getAuthToken: () => "test-token",
            listAgents: async () => [],
            listGames: async () => [],
          }));
          const realBilling = await import("@/lib/billing-api");
          mock.module("@/lib/billing-api", () => ({
            ...realBilling,
            getUserBillingWallet: async () => {
              walletCalls += 1;
              return walletHandler();
            },
          }));

          const { DashboardContent } = await import("@/app/dashboard/dashboard-content");

          // 1. Free user with 0 credits and no Pass -> NO credit readout in hero
          const view = render(createElement(DashboardContent));
          await waitFor(() => assert.equal(walletCalls, 1));
          assert.equal(view.queryByText(/credits?/i, { selector: "span" }), null);
          assert.equal(view.queryByText(/Game Master Pass/i), null);

          // 2. Independent branch A: 1 credit, NO Pass (exact singular label, NOT a link, privacy-masked)
          currentAccount = { id: "acct-one-cr", roles: ["user"] };
          walletHandler = async () => ({
            wallet: { totalCredits: 1, monthlyBalance: 0, purchasedGrant: 1 },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          view.rerender(createElement(DashboardContent));
          await waitFor(() => assert.ok(view.queryByText(/^1 credit$/i)));
          const oneCreditEl = view.getByText(/^1 credit$/i);
          assert.equal(oneCreditEl.closest("a"), null);
          assert.equal(view.queryByText(/Game Master Pass/i), null);
          const privateContainer = oneCreditEl.closest("p");
          assert.ok(privateContainer?.className.includes("ph-no-capture"));
          assert.equal(privateContainer?.hasAttribute("data-analytics-private"), true);
          // 1 whole spendable credit DOES allow upgrading completed incomplete history entries
          assert.ok(view.queryByRole("button", { name: /upgrade/i }));

          // 2b. F-016: Fractional legacy balance (600 mCr -> displays "1 credit", but spendable totalCredits === 0)
          //     MUST show "1 credit" in the masthead while withholding the Upgrade action!
          currentAccount = { id: "acct-frac-600", roles: ["user"] };
          walletHandler = async () => ({
            wallet: {
              totalCredits: 0,
              monthlyBalance: 0,
              purchasedGrant: 0,
              grantMillicredits: 600,
              purchasedMillicredits: 0,
              heldMillicredits: 0,
              protectedExpiredGrantMillicredits: 0,
              availableMillicredits: 600,
            },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          view.rerender(createElement(DashboardContent));
          await waitFor(() => assert.ok(view.queryByText(/^1 credit$/i)));
          assert.equal(view.queryByRole("button", { name: /upgrade/i }), null);

          // 3. Independent branch B: 0 credits WITH active Game Master Pass (NOT a link)
          currentAccount = { id: "acct-pass-zero", roles: ["user"] };
          walletHandler = async () => ({
            wallet: { totalCredits: 0, monthlyBalance: 0, purchasedGrant: 0 },
            entitlements: { gameMasterActive: true, planId: "game_master" },
          });
          view.rerender(createElement(DashboardContent));
          await waitFor(() => assert.ok(view.queryByText(/^0 credits$/i)));
          assert.ok(view.queryByText(/^Game Master Pass$/i));
          assert.equal(view.getByText(/^0 credits$/i).closest("a"), null);

          // 4. Synchronous render-time isolation on switch + stale response fence
          let resolveStaleWallet = null;
          currentAccount = { id: "acct-paid", roles: ["user"] };
          walletHandler = async () => ({
            wallet: { totalCredits: 2400, monthlyBalance: 1900, purchasedGrant: 500 },
            entitlements: { gameMasterActive: true, planId: "game_master" },
          });
          view.rerender(createElement(DashboardContent));
          await waitFor(() => assert.ok(view.queryByText(/^2,400 credits$/i)));

          walletHandler = () =>
            new Promise((resolve) => {
              resolveStaleWallet = () =>
                resolve({
                  wallet: { totalCredits: 9999, monthlyBalance: 9999, purchasedGrant: 0 },
                  entitlements: { gameMasterActive: true, planId: "game_master" },
                });
            });
          window.dispatchEvent(new Event("auth:session-ready"));
          await waitFor(() => assert.ok(resolveStaleWallet));

          // Switch to acct-b: previous 2,400 credits MUST vanish synchronously on rerender!
          currentAccount = { id: "acct-b", roles: ["user"] };
          walletHandler = async () => ({
            wallet: { totalCredits: 350, monthlyBalance: 0, purchasedGrant: 350 },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          view.rerender(createElement(DashboardContent));
          assert.equal(view.queryByText(/^2,400 credits$/i), null);
          assert.equal(view.queryByText(/^Game Master Pass$/i), null);

          // Resolve stale 9,999 response after acct-b renders 350 -> MUST be ignored!
          await waitFor(() => assert.ok(view.queryByText(/^350 credits$/i)));
          resolveStaleWallet();
          await new Promise((r) => setTimeout(r, 20));
          assert.ok(view.queryByText(/^350 credits$/i));
          assert.equal(view.queryByText(/^9,999 credits$/i), null);

          // 5. Same-account auth:session-ready refresh updates balance, and failed refresh clears stale balance
          walletHandler = async () => ({
            wallet: { totalCredits: 600, monthlyBalance: 0, purchasedGrant: 600 },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          window.dispatchEvent(new Event("auth:session-ready"));
          await waitFor(() => assert.ok(view.queryByText(/^600 credits$/i)));

          const callsBeforeError = walletCalls;
          walletHandler = async () => { throw new Error("network down"); };
          window.dispatchEvent(new Event("auth:session-ready"));
          await waitFor(() => assert.equal(walletCalls, callsBeforeError + 1));
          await waitFor(() => assert.equal(view.queryByText(/^600 credits$/i), null));

          // 6. Restore balance then verify sign-out hides readout immediately
          walletHandler = async () => ({
            wallet: { totalCredits: 420, monthlyBalance: 0, purchasedGrant: 420 },
            entitlements: { gameMasterActive: false, planId: "free" },
          });
          window.dispatchEvent(new Event("auth:session-ready"));
          await waitFor(() => assert.ok(view.queryByText(/^420 credits$/i)));
          currentAuthenticated = false;
          currentAccount = null;
          view.rerender(createElement(DashboardContent));
          assert.equal(view.queryByText(/^420 credits$/i), null);
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Dashboard hero credit readout subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });

  test("Comp Pass UI regressions (F-002..F-005, F-007): Pricing/Billing/DeleteAccount copy and Admin grant-revoke serialization & stale key reset", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import assert from "node:assert/strict";
          import { mock } from "bun:test";
          import { Window } from "happy-dom";
          import { createElement } from "react";

          const dom = new Window({ url: "http://localhost/admin/accounts/u1" });
          Object.assign(globalThis, {
            window: dom.window,
            document: dom.window.document,
            navigator: dom.window.navigator,
            HTMLElement: dom.window.HTMLElement,
            Node: dom.window.Node,
            Event: dom.window.Event,
            CustomEvent: dom.window.CustomEvent,
          });
          globalThis.IS_REACT_ACT_ENVIRONMENT = true;

          let walletPayload = null;
          const grantCalls = [];
          const revokeCalls = [];
          let grantImpl = null;
          let revokeImpl = null;

          mock.module("next/link", () => ({
            default: ({ href, children, ...rest }) => createElement("a", { href, ...rest }, children),
          }));
          mock.module("next/navigation", () => ({
            useSearchParams: () => new URLSearchParams(),
            usePathname: () => "/dashboard/billing",
            useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
          }));
          mock.module("@/hooks/use-auth", () => ({
            useAuth: () => ({
              authenticated: true,
              account: { id: "u1", roles: ["user"] },
              openSignIn: () => {},
              logout: async () => {},
            }),
          }));
          const actualApi = await import("./src/lib/api.ts");
          mock.module("@/lib/api", () => ({
            ...actualApi,
            deleteMyAccount: async () => {},
          }));
          mock.module("@/lib/analytics", () => ({
            clearDeletedAccountAnalytics: () => {},
          }));
          const actualBillingApi = await import("./src/lib/billing-api.ts");
          mock.module("@/lib/billing-api", () => ({
            ...actualBillingApi,
            getPublicBillingCatalog: async () => ({
              stripeConfigured: true,
              checkoutConfigured: true,
              stripeMode: "test",
              items: [
                {
                  id: "test:price_gm",
                  catalogKey: "game_master_monthly",
                  kind: "subscription",
                  planId: "game_master",
                  name: "Game Master Pass",
                  description: "Pass",
                  unitAmountCents: 1900,
                  currency: "usd",
                  creditsGranted: 1900,
                  rolloverCapMultiplier: 2,
                  sortOrder: 10,
                },
              ],
            }),
            getUserBillingWallet: async () => walletPayload,
            grantAdminCompPass: async (input) => {
              grantCalls.push(input);
              return grantImpl(input);
            },
            revokeAdminCompPass: async (input) => {
              revokeCalls.push(input);
              return revokeImpl(input);
            },
          }));

          const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
          const { PricingContent } = await import("./src/app/(site)/pricing/pricing-content.tsx");
          const { BillingContent } = await import("./src/app/dashboard/billing/billing-content.tsx");
          const { DeleteAccountSection } = await import("./src/app/dashboard/profile/delete-account-section.tsx");
          const { AdminAccountBillingSection } = await import("./src/app/admin/admin-account-billing-section.tsx");

          // 1. F-002: PricingContent for Comp Pass (perks-only & upfront credits) never promises recurring monthly credits or Stripe cancellation
          walletPayload = {
            stripeConfigured: true,
            checkoutConfigured: true,
            stripeMode: "test",
            hasBillingCustomer: true,
            entitlements: { gameMasterActive: true, planId: "game_master", source: "comp" },
            rosterQuota: { activeCount: 1, limit: 10, remaining: 9, canCreate: true, unlimited: false, planId: "game_master", grandfatheredOverLimit: false },
            subscription: {
              stripeSubscriptionId: "sub_old",
              planId: "game_master",
              status: "canceled",
              currentPeriodStart: "2026-01-01T00:00:00Z",
              currentPeriodEnd: "2026-02-01T00:00:00Z",
              cancelAt: null,
              cancelAtPeriodEnd: false,
              canceledAt: "2026-02-01T00:00:00Z",
              lastSyncedAt: "2026-02-01T00:00:00Z",
              unitAmountCents: 1900,
              currency: "usd",
            },
            compPass: {
              planId: "game_master",
              months: 3,
              creditsGranted: 0,
              startsAt: "2026-12-24T00:00:00Z",
              expiresAt: "2027-03-24T00:00:00Z",
            },
            wallet: { monthlyBalance: 0, purchasedGrant: 0, totalCredits: 0, monthlyAllowanceCap: 0, updatedAt: null, recentEntries: [] },
            catalog: [],
            recentCheckouts: [],
          };

          const pricingView = render(createElement(PricingContent));
          await waitFor(() => assert.ok(pricingView.queryByText(/Complimentary Pass perks active/i)));
          assert.equal(pricingView.queryByText(/House Credits every month/i), null);
          assert.equal(pricingView.queryByText(/Cancel anytime at period end via Stripe Customer Portal/i), null);
          assert.ok(pricingView.queryByText(/View Complimentary Pass/i));
          cleanup();

          // 2. F-003: BillingContent with canceled Stripe sub + active Comp Pass hides $19/mo and uses "Billing & Invoices"
          const billingView = render(createElement(BillingContent));
          await waitFor(() => assert.ok(billingView.queryByText(/Complimentary Pass/i)));
          assert.equal(billingView.queryByText(/\\$19\\/mo/i), null);
          assert.equal(billingView.queryByText(/Manage Subscription & Invoices/i), null);
          assert.ok(billingView.queryByText(/Billing & Invoices/i));
          cleanup();

          // 3. F-007 & F-011: Mixed Comp Pass + past_due Stripe sub warns on DeleteAccount AND preserves Stripe Portal CTA on Pricing
          walletPayload = {
            ...walletPayload,
            subscription: { ...walletPayload.subscription, status: "past_due", canceledAt: null },
          };
          const mixedPricingView = render(createElement(PricingContent));
          await waitFor(() =>
            assert.ok(mixedPricingView.queryByRole("button", { name: /Manage Outstanding Stripe Subscription/i })),
          );
          assert.equal(mixedPricingView.queryByText(/no Stripe billing or cancellation needed/i), null);
          assert.ok(mixedPricingView.queryByText(/manage or cancel your outstanding Stripe subscription/i));
          cleanup();

          const delView = render(createElement(DeleteAccountSection));
          fireEvent.click(delView.getByRole("button", { name: /Delete my account/i }));
          await waitFor(() =>
            assert.ok(
              delView.queryByText(/complimentary Game Master Pass ends immediately, and automatic Stripe subscription cancellation is queued/i),
            ),
          );
          cleanup();

          // 4. F-004, F-005, F-009, F-010: AdminAccountBillingSection preserves actionId across Refresh,
          //    closes revoke confirmation if active pass changes from A -> B, clears key after revoke,
          //    and serializes grant vs revoke.
          let resolveGrant;
          grantImpl = async () => { throw new Error("network dropped"); };
          revokeImpl = async () => ({ revokedCount: 1, revokedAt: "2026-12-24T12:00:00Z" });

          const adminSummary = {
            ...walletPayload,
            activeCompPassId: "comp-pass:first",
            adminCompPasses: [],
          };
          const adminView = render(
            createElement(AdminAccountBillingSection, {
              userId: "u1",
              summary: adminSummary,
              loading: false,
              error: "",
              canGrant: true,
              onRefresh: async () => {},
            }),
          );

          // Simulate ambiguous grant failure -> retains pendingCompRef EVEN across manual Refresh (F-009)
          fireEvent.change(adminView.getByLabelText(/Internal comp pass audit reason/i), {
            target: { value: "Creator grant" },
          });
          fireEvent.click(adminView.getByRole("button", { name: /Extend Comp Pass/i }));
          await waitFor(() => assert.equal(grantCalls.length, 1));
          const firstActionId = grantCalls[0].actionId;

          fireEvent.click(adminView.getByRole("button", { name: /^Refresh$/i }));
          fireEvent.click(adminView.getByRole("button", { name: /Extend Comp Pass/i }));
          await waitFor(() => assert.equal(grantCalls.length, 2));
          assert.equal(grantCalls[1].actionId, firstActionId);

          // F-010: Open revoke confirmation for pass A, then update summary to replacement pass B -> confirmation MUST close & clear!
          fireEvent.click(adminView.getByRole("button", { name: /Revoke Comp Pass/i }));
          fireEvent.change(adminView.getByLabelText(/Internal comp pass revoke reason/i), {
            target: { value: "Revoke pass A" },
          });
          const replacedSummary = {
            ...adminSummary,
            activeCompPassId: "comp-pass:second",
          };
          adminView.rerender(
            createElement(AdminAccountBillingSection, {
              userId: "u1",
              summary: replacedSummary,
              loading: false,
              error: "",
              canGrant: true,
              onRefresh: async () => {},
            }),
          );
          await waitFor(() => assert.equal(adminView.queryByRole("button", { name: /Confirm revoke/i }), null));

          // Re-open revoke for pass B -> submits pass B's ID and clears pendingCompRef (F-004)
          fireEvent.click(adminView.getByRole("button", { name: /Revoke Comp Pass/i }));
          fireEvent.change(adminView.getByLabelText(/Internal comp pass revoke reason/i), {
            target: { value: "Revoked pass B" },
          });
          fireEvent.click(adminView.getByRole("button", { name: /Confirm revoke/i }));
          await waitFor(() => assert.equal(revokeCalls.length, 1));
          assert.equal(revokeCalls[0].expectedCompPassId, "comp-pass:second");

          // Resubmit identical grant inputs -> MUST receive a fresh actionId (F-004), and while pending, Revoke button is disabled (F-005)
          grantImpl = () =>
            new Promise((resolve) => {
              resolveGrant = resolve;
            });
          fireEvent.click(adminView.getByRole("button", { name: /Extend Comp Pass/i }));
          await waitFor(() => assert.equal(grantCalls.length, 3));
          assert.notEqual(grantCalls[2].actionId, firstActionId);
          const revokeBtnWhileGranting = adminView.getByRole("button", { name: /Revoke Comp Pass/i });
          assert.equal(revokeBtnWhileGranting.disabled, true);

          resolveGrant({
            applied: false,
            compPass: { planId: "game_master", months: 1, creditsGranted: 1900, startsAt: "2026-12-24T00:00:00Z", expiresAt: "2027-01-24T00:00:00Z" },
            adminCompPass: { id: "comp-pass:revoked", userId: "u1", planId: "game_master", months: 1, creditsGranted: 1900, startsAt: "2026-12-24T00:00:00Z", expiresAt: "2027-01-24T00:00:00Z", grantedByUserId: "a1", reason: "Creator grant", revokedAt: "2026-12-24T12:00:00Z", revokedByUserId: "a1", revokedReason: "Revoked", createdAt: "2026-12-24T00:00:00Z" },
            wallet: { monthlyBalance: 0, purchasedGrant: 1900, totalCredits: 1900, monthlyAllowanceCap: 0 },
          });
          await waitFor(() => assert.ok(adminView.queryByText(/already applied and later revoked/i)));
          const statusNotice = adminView.getByRole("status").textContent ?? "";
          assert.doesNotMatch(statusNotice, /active through/i);
          cleanup();
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stderr: "pipe", stdout: "pipe" },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `Comp Pass UI regression subprocess failed:\nSTDOUT:\n${result.stdout.toString()}\nSTDERR:\n${result.stderr.toString()}`,
      );
    }
    expect(result.exitCode).toBe(0);
  });
});
