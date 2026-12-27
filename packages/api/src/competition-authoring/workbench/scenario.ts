import { assertCommunicationPhaseMatchesPolicy, assertMinglePhaseMatchesPolicy, type CommunicationPhase, type MinglePhase } from "@influence/engine/competitions/communication";
import type { PackageAudience, PackageNext, PackageObservation, PackageTransition } from "@influence/engine/competitions/package-contract";
import { assertMingleLookupSupport } from "@influence/engine/competitions/package-integrity";
import { resultFromRanking } from "@influence/engine/competitions/result";
import { validateSceneRecipe, type SceneRecipe, type SceneResult, type SceneSpeech } from "@influence/engine/competitions/scene";
import { canonicalDigest, idSchema, objectSchema, parsePackageSchema, validateValue } from "@influence/engine/competitions/schemas";
import { GuestError, type Workspace } from "./workspace";

type Next = Exclude<PackageNext, { kind: "decision" }> | {
  kind: "decision"; actorId: string; opportunityId: string; instructions: string;
  actionSchema: string; tools?: { id: string; label: string; inputSchema: string }[];
};
type Step = { advance: true } | { action: unknown } | { reject: unknown } | { lookup: string; input: unknown };
interface Scenario {
  seed?: string;
  audience?: PackageAudience;
  steps: Step[];
  expect?: { path: string[]; equals: unknown }[];
}

const scenarioSchema = objectSchema({
  seed: idSchema,
  audience: { oneOf: [objectSchema({ kind: { enum: ["combined", "shared"] } }), objectSchema({ kind: { const: "seat" }, playerId: idSchema })] },
  steps: { type: "array", items: { oneOf: [
    objectSchema({ advance: { const: true } }), objectSchema({ action: {} }), objectSchema({ reject: {} }),
    objectSchema({ lookup: idSchema, input: {} }),
  ] } },
  expect: { type: "array", items: objectSchema({ path: { type: "array", items: idSchema }, equals: {} }) },
}, ["seed", "audience", "expect"]);

function assertExpected(output: unknown, expected: NonNullable<Scenario["expect"]>) {
  for (const { path, equals } of expected) {
    let actual = output;
    for (const key of path) {
      if (!actual || typeof actual !== "object" || !Object.hasOwn(actual, key)) throw new Error("Missing " + JSON.stringify(path));
      actual = (actual as Record<string, unknown>)[key];
    }
    if (canonicalDigest(actual) !== canonicalDigest(equals)) {
      throw new Error(`At ${JSON.stringify(path)} expected ${JSON.stringify(equals)}, received ${JSON.stringify(actual)}`);
    }
  }
}

/** Both a rehearsal and a recorded example use the host's participant filtering. */
export function previewScene(workspace: Workspace, recipe: SceneRecipe, speech?: SceneSpeech, result?: SceneResult) {
  const scene = validateSceneRecipe(recipe, workspace.initialize.roster, ["spatial_background", workspace.backgroundId]);
  if (scene.kind === "conversation" && speech) {
    if (scene.inventory) scene.inventory.owners = scene.inventory.owners.filter(owner => speech.participants.includes(owner.playerId));
    if (scene.playerLabels) scene.playerLabels = scene.playerLabels.filter(label => speech.participants.includes(label.playerId));
  }
  return { scene, ...(speech && { speech }), ...(result && { result }) };
}

// Run an author's finite sequence in memory. No player calls, stored matches,
// qualification receipts or access to the reviewer's independent fixtures.
export async function runScenario(workspace: Workspace, input: unknown) {
  const { seed = "sample", audience = { kind: "combined" }, steps, expect } = validateValue<Scenario>(scenarioSchema, input, "scenario");
  const { invoke, initialize, design } = workspace;
  const { roster, commission } = initialize;
  if (audience.kind === "seat" && !roster.includes(audience.playerId)) throw new Error("Unknown scenario seat");
  const scenes: { scene: SceneRecipe; speech?: SceneSpeech; result?: SceneResult }[] = [];
  const history: unknown[] = [];
  const phases: (CommunicationPhase | MinglePhase)[] = [];
  const lookups: unknown[] = [];
  let reads = 0;
  let result: SceneResult | undefined;
  let observation: unknown;
  let context: unknown;

  function sampleActor(phase: MinglePhase) {
    return audience.kind === "seat" && phase.eligible.includes(audience.playerId) ? audience.playerId : phase.eligible[0]!;
  }

  async function project(state: unknown, kind: SceneRecipe["kind"], events: unknown[], speech?: SceneSpeech) {
    const seen = await invoke<PackageObservation>("observe", { state, audience, events });
    observation = seen.observation;
    const recipes = await invoke<SceneRecipe[]>("present", { observation, kind, events: seen.visibleEvents ?? [] });
    if (kind !== "play" && recipes.length !== 1) throw new Error(`Expected exactly one ${kind} scene`);
    for (const recipe of recipes) {
      if (recipe.kind !== kind) throw new Error(`Expected a ${kind} scene, received ${recipe.kind}`);
      scenes.push(previewScene(workspace, recipe, speech, result));
    }
  }

  async function accept({ state, events }: PackageTransition): Promise<Next> {
    reads = 0;
    const opening = history.length === 0;
    history.push(...events);
    const replay = await invoke<{ state: unknown }>("replay", { events: history });
    if (canonicalDigest(state) !== canonicalDigest(replay.state)) throw new Error("Replay diverged from the accepted state");
    await project(state, opening ? "rules" : "play", opening ? [] : events);
    const next = await invoke<Next>("next", { state });
    context = undefined;
    if (next.kind === "terminal") {
      const { orderedPlayerIds } = await invoke<{ orderedPlayerIds: string[] }>("result", { state });
      result = { orderedPlayerIds, outcome: resultFromRanking(roster, orderedPlayerIds, commission.outcome) };
      await project(state, "results", []);
    } else if (next.kind !== "automatic") {
      if (next.kind !== "decision") {
        const policy = design.communication.find(item => item.id === next.policyId);
        if (!policy || phases.some(p => p.phaseId === next.phaseId) || phases.filter(p => p.policyId === policy.id).length >= policy.maxOccurrences) {
          throw new Error("Undeclared or repeated conversation phase " + next.phaseId);
        }
        const samples: Pick<SceneSpeech, "channelKind" | "participants" | "speakerId">[] = [];
        if (next.kind === "mingle") {
          assertMinglePhaseMatchesPolicy(next, policy, roster);
          assertMingleLookupSupport(policy, workspace.contracts.compose_context);
          const speakerId = sampleActor(next);
          // Show an illustrative pair after a solo start, without running a player or staging a ballot.
          const participants = policy.start === "shared" ? next.eligible : [speakerId, next.eligible.find(id => id !== speakerId)!];
          samples.push({ speakerId, participants, channelKind: "group" });
        } else {
          assertCommunicationPhaseMatchesPolicy(next, policy, roster);
          const priorWindows = new Set(phases.flatMap(phase => phase.kind === "communication" ? phase.windows.map(item => item.window.id) : []));
          for (const { window } of next.windows) {
            if (priorWindows.has(window.id)) throw new Error("Repeated conversation window " + window.id);
            const { members, kind } = window.channels[0]!;
            samples.push({ speakerId: window.order[0]!, participants: members, channelKind: kind });
          }
        }
        phases.push(next);
        for (const sample of samples) {
          if (audience.kind === "seat" && !sample.participants.includes(audience.playerId)
            || audience.kind === "shared" && (sample.channelKind === "whisper" || sample.participants.length !== roster.length)) continue;
          await project(state, "conversation", [], {
            ...sample,
            previousSpeakerId: null, addressedPlayerId: null, replyToPlayerId: null, text: "What would make you change your mind?",
          });
        }
      } else {
        parsePackageSchema(next.actionSchema);
        const tools = next.tools ?? [];
        if (new Set(tools.map(t => t.id)).size !== tools.length) throw new Error("Duplicate lookup IDs");
        for (const tool of tools) parsePackageSchema(tool.inputSchema);
      }
      const actorId = next.kind === "decision" ? next.actorId : next.kind === "mingle" ? sampleActor(next) : next.windows[0]!.window.order[0]!;
      if (!roster.includes(actorId)) throw new Error("Unknown actor " + actorId);
      const observed = await invoke<PackageObservation>("observe", { state, audience: { kind: "seat", playerId: actorId }, events: [] });
      const opportunity = next.kind === "decision" ? { kind: "action", instructions: next.instructions }
        : next.kind === "mingle" ? { kind: "speech", instructions: "Negotiate during Mingle. The House supplies the current choices." }
        : { kind: "speech", instructions: next.windows[0]!.purpose ?? "Speak briefly or pass." };
      const composed = await invoke<{ kind: string; value: unknown }>("compose_context", {
        kind: "context", actorId, observation: observed.observation, opportunity: { id: "turn", ...opportunity }, dialogue: [],
      });
      if (composed.kind !== "context") throw new Error("Expected actor context");
      context = composed.value;
    }
    return next;
  }

  let current = await invoke<PackageTransition>("initialize", { ...initialize, seed });
  let next = await accept(current);
  for (const [index, step] of steps.entries()) {
    const { state } = current;
    try {
      let command;
      if ("advance" in step) {
        if (next.kind === "automatic") command = next;
        else if (next.kind === "communication" || next.kind === "mingle") command = { kind: "communication_completed", phaseId: next.phaseId };
        else throw new Error("Advance requires an automatic or communication step");
      } else if ("reject" in step) {
        try { await invoke("propose", { state, command: step.reject }); }
        catch (error) {
          if (error instanceof GuestError && error.code === "invalid_action") continue;
          throw error;
        }
        throw new Error("Expected invalid_action but the command succeeded");
      } else {
        if ("lookup" in step) {
          if (next.kind !== "decision" && next.kind !== "mingle") throw new Error("Expected a decision or Mingle");
          const actorId = next.kind === "decision" ? next.actorId : sampleActor(next);
          const pending = next;
          const source = pending.kind === "decision" ? pending : design.communication.find(item => item.id === pending.policyId);
          const tool = source && "tools" in source && source.tools?.find(t => t.id === step.lookup);
          if (!tool) throw new Error("Unavailable lookup " + step.lookup);
          if (++reads > 2) throw new Error("Only two read-only checks are available per decision");
          validateValue(parsePackageSchema(tool.inputSchema), step.input, "lookup input");
          const observed = await invoke<PackageObservation>("observe", { state, audience: { kind: "seat", playerId: actorId }, events: [] });
          const response = await invoke<{ kind: string; value: unknown }>("compose_context", {
            kind: "lookup", actorId, observation: observed.observation, toolId: step.lookup, input: step.input,
          });
          if (response.kind !== "lookup") throw new Error("Expected lookup response");
          lookups.push(response.value);
          continue;
        }
        if (next.kind !== "decision") throw new Error("Expected a decision");
        const { actorId, opportunityId } = next;
        validateValue(parsePackageSchema(next.actionSchema), step.action, "action");
        command = { kind: "action", actorId, opportunityId, action: step.action };
      }
      current = await invoke<PackageTransition>("propose", { state, command });
      next = await accept(current);
    } catch (error) {
      throw new Error(`Step ${index + 1} (${next.kind}): ${error}`, { cause: error });
    }
  }
  const output = { state: current.state, events: history, next, observation, context, lookups, result, scenes };
  assertExpected(output, expect ?? []);
  return output;
}
