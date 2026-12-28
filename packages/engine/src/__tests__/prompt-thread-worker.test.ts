import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROTOCOL_SCHEMA_HASH,
  PROTOCOL_VERSION,
  hashCanonicalJson,
  type EvidenceCardApprovalArtifact,
  type EvidenceCardDraftArtifact,
  type FrozenCaseArtifact,
} from "@influence/prompt-lab-protocol";
import {
  createPromptThreadWorkerHandshake,
  computePromptThreadWorkerActionSchemaHash,
  computePromptThreadWorkerHarnessDigest,
  computePromptThreadWorkerPolicyDigest,
  listPromptThreadWorkerHarnessFiles,
  PromptThreadWorkerError,
  runPromptThreadWorkerIntentProbe,
  runPromptThreadWorker,
} from "../prompt-thread-worker";
import type { PromptThreadMingleIntentProbeResult } from "../prompt-thread-lab";
import { listInfluenceAgentSources } from "../scripts/engine-sources";

const caseValue = {
  protocolVersion: PROTOCOL_VERSION,
  schemaHash: PROTOCOL_SCHEMA_HASH,
  kind: "frozen_case",
  createdAt: "2026-01-01T00:00:00.000Z",
  caseId: `sha256:${"1".repeat(64)}`,
  sourceReceiptHash: `sha256:${"2".repeat(64)}`,
  privateData: {},
} satisfies FrozenCaseArtifact;

const draft = {
  protocolVersion: PROTOCOL_VERSION,
  schemaHash: PROTOCOL_SCHEMA_HASH,
  kind: "evidence_card_draft",
  createdAt: "2026-01-01T00:00:00.000Z",
  caseHash: hashCanonicalJson(caseValue),
  provenance: "manual",
  items: [],
} satisfies EvidenceCardDraftArtifact;

const approval = {
  protocolVersion: PROTOCOL_VERSION,
  schemaHash: PROTOCOL_SCHEMA_HASH,
  kind: "evidence_card_approval",
  createdAt: "2026-01-01T00:00:00.000Z",
  caseHash: hashCanonicalJson(caseValue),
  cardHash: hashCanonicalJson(draft),
  reviewer: "producer",
} satisfies EvidenceCardApprovalArtifact;

function input(overrides: Record<string, unknown> = {}) {
  const harnessDigest = "harness-a";
  const compilerPolicyDigest = "policy-a";
  const actionSchemaHash = "action";
  return {
    handshake: createPromptThreadWorkerHandshake({
      harnessDigest,
      compilerPolicyDigest,
      actionSchemaHash,
    }),
    caseValue,
    evidenceDraft: draft,
    evidenceApproval: approval,
    cell: {
      cellId: "cell-1", branchId: "branch-1", turn: 1, actorId: "finn",
      actorLineage: "opaque-lineage-finn", model: "gpt-5.4-nano-2026-03-17",
      revision: "sha", compilerPolicyDigest, runtimeHash: "runtime", actionSchemaHash, harnessDigest,
    },
    expected: {
      revision: "sha",
      compilerPolicyDigest,
      runtimeHash: "runtime",
      actionSchemaHash,
      harnessDigest,
    },
    ...overrides,
  };
}

const dependencies = {
  executeCell: async (
    _caseValue: FrozenCaseArtifact,
    value: {
      turn: 1 | 2 | 3 | 4;
      model: string;
      promptCacheKey: string;
      previousResponses: unknown[];
      dispatch: (request: Record<string, unknown>) => Promise<unknown>;
    },
  ) => {
    const request = {
      model: value.model,
      prompt_cache_key: value.promptCacheKey,
      input: "real revision prompt",
      instructions: "real revision instructions",
    };
    const response = await value.dispatch(request);
    return {
      request,
      response,
      capture: {
        caseId: caseValue.caseId,
        actorOrder: [],
        traces: [],
        turns: [],
        movementRecords: [],
        checkpoints: [],
        selectionExplanations: [],
      },
      checkpoint: {
        protocolVersion: PROTOCOL_VERSION,
        schemaHash: PROTOCOL_SCHEMA_HASH,
        kind: "continuation_checkpoint" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        branchId: "source",
        cellId: "source-turn",
        turn: value.turn,
        privateState: {},
      },
    };
  },
};

function validIntentProbe(): PromptThreadMingleIntentProbeResult {
  return {
    version: 1,
    caseId: caseValue.caseId,
    providerCalls: 0,
    probes: ["finn", "lyra"].map((actorId) => ({
      action: "mingle-intent" as const,
      actorId,
      promptClass: "strategic_decision",
      laneSummary: {
        protectedCount: 4,
        hotCount: 0,
        authorizedHistoryCount: 1,
        selectedHistoryCount: 1,
      },
      budget: {
        envelopeChars: 16_000,
        historyBudgetChars: 1_200,
        protectedChars: 17_000,
        hotChars: 2,
        historyChars: 400,
      },
      items: [{
        sourceId: "transcript:1",
        entrySequence: 1,
        rankSlot: 0,
        overlapCount: 3,
        relevanceScore: 30.5,
        prioritySpeakerMatch: true,
        currentRoundMatch: true,
        rankingScore: 255.5,
        serializedChars: 200,
        terminalReason: "selected_history" as const,
      }],
    })),
  };
}

describe("prompt-thread worker", () => {
  it("emits an attested provider-free strategic intent probe", async () => {
    const result = await runPromptThreadWorkerIntentProbe(caseValue, {
      computeHarnessDigest: async () => "harness-probe",
      computePolicyDigest: async () => "policy-probe",
      computeActionSchemaHash: async () => "action-probe",
      executeProbe: async () => validIntentProbe(),
    });

    expect(result.status).toBe("completed");
    expect(result.caseHash).toBe(hashCanonicalJson(caseValue));
    expect(result.handshake).toMatchObject({
      harnessDigest: "harness-probe",
      compilerPolicyDigest: "policy-probe",
      actionSchemaHash: "action-probe",
    });
    expect(result.probe.providerCalls).toBe(0);
  });

  it("rejects invalid injected strategic intent probe results", async () => {
    const invalidProbes: Array<PromptThreadMingleIntentProbeResult> = [
      {
        ...validIntentProbe(),
        providerCalls: 1,
      } as unknown as PromptThreadMingleIntentProbeResult,
      {
        ...validIntentProbe(),
        caseId: `sha256:${"9".repeat(64)}`,
      },
      {
        ...validIntentProbe(),
        probes: validIntentProbe().probes.slice(0, 1),
      },
      {
        ...validIntentProbe(),
        probes: validIntentProbe().probes.map((probe, index) => (
          index === 0
            ? {
                ...probe,
                action: "mingle-turn",
              }
            : probe
        )),
      } as unknown as PromptThreadMingleIntentProbeResult,
      {
        ...validIntentProbe(),
        probes: validIntentProbe().probes.map((probe, index) => (
          index === 0
            ? {
                ...probe,
                promptClass: "ordinary_speech",
              }
            : probe
        )),
      } as unknown as PromptThreadMingleIntentProbeResult,
    ];

    for (const probe of invalidProbes) {
      await expect(runPromptThreadWorkerIntentProbe(caseValue, {
        computeHarnessDigest: async () => "harness-probe",
        computePolicyDigest: async () => "policy-probe",
        computeActionSchemaHash: async () => "action-probe",
        executeProbe: async () => probe,
      })).rejects.toMatchObject({
        code: "worker_failure",
      });
    }
  });

  it("tracks extracted agent sources for the worker handshake and provider evaluation", async () => {
    const root = await mkdtemp(join(tmpdir(), "influence-agent-sources-"));
    try {
      const src = join(root, "packages/engine/src");
      const schemas = join(src, "agent/schemas");
      await mkdir(schemas, { recursive: true });
      await writeFile(join(src, "agent.ts"), "export class InfluenceAgent {}");
      await writeFile(join(schemas, "vote.ts"), "export const vote = 1");
      const before = await computePromptThreadWorkerActionSchemaHash(root);
      await writeFile(join(schemas, "vote.test.ts"), "test()");
      await writeFile(join(src, "agent/README.md"), "Documentation");
      expect(await computePromptThreadWorkerActionSchemaHash(root)).toBe(before);
      await writeFile(join(schemas, "vote.ts"), "export const vote = 2");
      expect(await computePromptThreadWorkerActionSchemaHash(root)).not.toBe(before);
      expect(await listInfluenceAgentSources(root)).toEqual([
        "packages/engine/src/agent.ts",
        "packages/engine/src/agent/schemas/vote.ts",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("computes its harness digest from the checkout instead of accepting one", async () => {
    const first = await computePromptThreadWorkerHarnessDigest();
    const second = await computePromptThreadWorkerHarnessDigest();
    const policy = await computePromptThreadWorkerPolicyDigest();
    const action = await computePromptThreadWorkerActionSchemaHash();
    const harnessFiles = await listPromptThreadWorkerHarnessFiles();
    expect(first).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(policy).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(action).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(harnessFiles).toEqual(expect.arrayContaining([
      "packages/engine/src/prompt-thread-worker.ts",
      "packages/engine/src/prompt-thread-lab.ts",
      "packages/engine/src/game-state.ts",
      "packages/engine/src/operator-turn-text.ts",
      "packages/engine/src/phases/phase-runner-context.ts",
      "packages/api/src/services/prompt-thread-provider-broker.ts",
      "packages/prompt-lab-protocol/src/schemas.ts",
    ]));
    expect(harnessFiles).not.toContain(
      "packages/engine/src/context-recall-plan.ts",
    );
  });

  it("uses only the injected broker once and checkpoints isolated branch state", async () => {
    const requests: Record<string, unknown>[] = [];
    const result = await runPromptThreadWorker(input({
      brokerTransport: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { status: "completed", output: "hello" };
      },
    }), dependencies);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.prompt_cache_key).toBe("opaque-lineage-finn");
    expect(result.checkpoint.privateState.actorLineages).toEqual({ finn: "opaque-lineage-finn" });
    expect(result.branchState).not.toBe((input() as { branchState?: unknown }).branchState);
  });

  it("applies a saved response without dispatching", async () => {
    let calls = 0;
    const result = await runPromptThreadWorker(input({
      savedResponse: { status: "completed", output: "saved" },
      brokerTransport: async () => { calls += 1; return {}; },
    }), dependencies);
    expect(calls).toBe(0);
    expect(result.dispatched).toBe(false);
    expect(result.checkpoint.privateState.appliedCellIds).toEqual(["cell-1"]);
  });

  it("rejects protocol mismatch, actor lineage reuse drift, duplicate cells, and transport failure", async () => {
    await expect(runPromptThreadWorker(input({
      handshake: {
        ...createPromptThreadWorkerHandshake({
          harnessDigest: "other",
          compilerPolicyDigest: "policy-a",
          actionSchemaHash: "action",
        }),
        schemaHash: "sha256:bad",
      },
    }), dependencies)).rejects.toMatchObject({ code: "protocol_mismatch" } satisfies Partial<PromptThreadWorkerError>);
    await expect(runPromptThreadWorker(input({
      branchState: { appliedCellIds: [], actorLineages: { finn: "other-lineage" }, providerResponses: [] },
    }), dependencies)).rejects.toMatchObject({ code: "input_mismatch" });
    await expect(runPromptThreadWorker(input({
      cell: {
        ...(input().cell as object),
        turn: 2,
      },
      branchState: {
        appliedCellIds: ["cell-1"],
        actorLineages: {},
        providerResponses: [{ status: "completed" }],
      },
    }), dependencies)).rejects.toMatchObject({ code: "duplicate_cell" });
    await expect(runPromptThreadWorker(input({
      brokerTransport: async () => { throw new Error("boom"); },
    }), dependencies)).rejects.toMatchObject({ code: "provider_failure" });
    await expect(runPromptThreadWorker(input({
      brokerTransport: async () => ({ status: "completed" }),
    }), {
      executeCell: async () => { throw new Error("compiler failed"); },
    })).rejects.toMatchObject({ code: "worker_failure" });
  });
});
