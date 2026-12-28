import { communicationPhaseSchema, minglePhaseSchema, type CommunicationPhase, type MinglePhase } from "./communication";
import type { CompetitionContext } from "./context";
import { competitionContextSchema } from "./context";
import type { RuntimeModule, RuntimeOperation } from "./protocol";
import { houseCommissionSchema, type HouseCommission } from "./result";
import { sceneRecipesSchema, type SceneRecipe } from "./scene";
import { idSchema, objectSchema } from "./schemas";

export type PackageAudience = { kind: "combined" | "shared" } | { kind: "seat"; playerId: string };
export interface PackageInput<Config = unknown> { seed: string; roster: string[]; commission: HouseCommission; config: Config }
export interface PackageTool { id: string; label: string; inputSchema: object }
export interface PackageDecision {
  kind: "decision"; actorId: string; opportunityId: string; actionSchema: object; instructions: string; tools?: PackageTool[];
}
export type PackageNext<Automatic = unknown> = PackageDecision | CommunicationPhase | MinglePhase
  | { kind: "automatic"; trigger: Automatic } | { kind: "terminal" };
export type PackageCommand<Action = unknown, Automatic = unknown> =
  | { kind: "action"; actorId: string; opportunityId: string; action: Action }
  | { kind: "automatic"; trigger: Automatic }
  | { kind: "communication_completed"; phaseId: string };
export interface PackageTransition<State = unknown, Event = unknown> { state: State; events: Event[] }
export interface PackageBoard {
  width: number; height: number;
  cells: { column: number; row: number; ownerId?: string; label?: string; highlight?: boolean }[];
}
export interface PackageObservation<Observation = unknown, VisibleEvent = unknown> {
  observation: Observation; visibleEvents?: VisibleEvent[]; board?: PackageBoard;
}
export interface PackageOpportunity { id: string; kind: "action" | "speech"; instructions: string }
export interface PackageContextInput<Observation = unknown> {
  observation: Observation; actorId: string; opportunity: PackageOpportunity;
  dialogue: { id: string; actorId: string; text: string }[];
}
export interface PackagePresentInput<Observation = unknown, VisibleEvent = unknown> {
  observation: Observation; kind: SceneRecipe["kind"]; events: VisibleEvent[];
}
export interface PackageLookupInput<Observation = unknown, Input = unknown> {
  observation: Observation; actorId: string; toolId: string; input: Input;
}
export interface PackageLookupResult<Data = unknown> { data: Data; board?: PackageBoard }

const list = (items: object, minItems = 0) => ({ type: "array", items, minItems });
const literal = (value: string) => ({ const: value });
const text = { type: "string" };
const ids = { ...list(idSchema, 1), uniqueItems: true };
const index = { type: "integer", minimum: 0, maximum: 31 };
const dimension = { type: "integer", minimum: 1, maximum: 32 };
const boardSchema = objectSchema({ width: dimension, height: dimension, cells: { ...list(objectSchema({
  column: index, row: index, ownerId: idSchema, label: text, highlight: { type: "boolean" },
}, ["ownerId", "label", "highlight"])), maxItems: 1024 } });
const audienceSchema = { oneOf: [objectSchema({ kind: literal("combined") }), objectSchema({ kind: literal("shared") }),
  objectSchema({ kind: literal("seat"), playerId: idSchema })] };

// Dynamic schemas are transported as JSON text and validated by the host before use.
const decisionProperties = { kind: literal("decision"), actorId: idSchema, opportunityId: idSchema,
  actionSchema: text, instructions: text, tools: list(objectSchema({ id: idSchema, label: idSchema, inputSchema: text })) };

type PackageTask<Config, State, Event, Action, Automatic, Observation, VisibleEvent, LookupInput, LookupData> = {
  configSchema: object; stateSchema: object; eventSchema: object; actionSchema: object; automaticSchema: object;
  observationSchema: object; visibleEventSchema?: object; lookupInputSchema?: object; lookupResultSchema?: object;
  implement: {
    initialize(input: PackageInput<Config>): PackageTransition<State, Event>;
    next(input: { state: State }): PackageNext<Automatic>;
    propose(input: { state: State; command: PackageCommand<Action, Automatic> }): PackageTransition<State, Event>;
    replay(input: { events: Event[] }): { state: State };
    observe(input: { state: State; audience: PackageAudience; events: Event[] }): PackageObservation<Observation, VisibleEvent>;
    context(input: PackageContextInput<Observation>): CompetitionContext;
    present(input: PackagePresentInput<Observation, VisibleEvent>): SceneRecipe[];
    result(input: { state: State }): { orderedPlayerIds: string[] };
    lookup?(input: PackageLookupInput<Observation, LookupInput>): PackageLookupResult<LookupData>;
  };
};

export function packageOperations<Config, State, Event, Action, Automatic, Observation, VisibleEvent = Event, LookupInput = never, LookupData = never>(
  task: PackageTask<Config, State, Event, Action, Automatic, Observation, VisibleEvent, LookupInput, LookupData>,
): Record<"rules" | "context" | "presentation", RuntimeModule> {
  const { configSchema, stateSchema, eventSchema, actionSchema, automaticSchema, observationSchema, implement } = task;
  const visibleEvents = list(task.visibleEventSchema ?? eventSchema);
  const state = objectSchema({ state: stateSchema });
  const transition = objectSchema({ state: stateSchema, events: list(eventSchema, 1) });
  const events = list(eventSchema);
  const opportunity = { id: idSchema, instructions: text };
  const context = { observation: observationSchema, actorId: idSchema, opportunity: objectSchema({ ...opportunity, kind: { enum: ["speech", "action"] } }), dialogue: list(objectSchema({ id: idSchema, actorId: idSchema, text })) };
  const noValue = { type: "null" };
  const lookupInputSchema = task.lookupInputSchema ?? noValue;
  const lookupDataSchema = task.lookupResultSchema ?? noValue;
  const operation = <Input, Output>(inputSchema: object, outputSchema: object, run: (input: Input) => Output): RuntimeOperation => ({
    inputSchema, outputSchema, run: value => run(value as Input),
  });
  return {
    rules: { role: "rules", operations: {
      initialize: operation(objectSchema({ seed: idSchema, roster: ids, commission: houseCommissionSchema, config: configSchema }), transition, implement.initialize),
      next: operation(state, { oneOf: [objectSchema(decisionProperties, ["tools"]), communicationPhaseSchema, minglePhaseSchema,
        objectSchema({ kind: literal("automatic"), trigger: automaticSchema }), objectSchema({ kind: literal("terminal") })] }, (input: { state: State }) => {
        const next = implement.next(input);
        if (next.kind !== "decision") return next;
        return { ...next, actionSchema: JSON.stringify(next.actionSchema), ...(next.tools && { tools: next.tools.map(tool => ({ ...tool, inputSchema: JSON.stringify(tool.inputSchema) })) }) };
      }),
      propose: operation(objectSchema({ state: stateSchema, command: { oneOf: [
        objectSchema({ kind: literal("action"), actorId: idSchema, opportunityId: idSchema, action: actionSchema }),
        objectSchema({ kind: literal("automatic"), trigger: automaticSchema }),
        objectSchema({ kind: literal("communication_completed"), phaseId: idSchema }),
      ] } }), transition, implement.propose),
      replay: operation(objectSchema({ events: list(eventSchema, 1) }), state, implement.replay),
      observe: operation(objectSchema({ state: stateSchema, audience: audienceSchema, events }),
        objectSchema({ observation: observationSchema, visibleEvents, board: boardSchema }, ["visibleEvents", "board"]), implement.observe),
      result: operation(state, objectSchema({ orderedPlayerIds: ids }), implement.result),
    } },
    context: { role: "context", operations: {
      compose_context: operation({ oneOf: [objectSchema({ kind: literal("context"), ...context }),
        ...(implement.lookup ? [objectSchema({ kind: literal("lookup"), observation: observationSchema, actorId: idSchema, toolId: idSchema, input: lookupInputSchema })] : [])] },
      { oneOf: [objectSchema({ kind: literal("context"), value: competitionContextSchema }),
        ...(implement.lookup ? [objectSchema({ kind: literal("lookup"), value: objectSchema({ data: lookupDataSchema, board: boardSchema }, ["board"]) })] : [])] },
      (input: ({ kind: "context" } & PackageContextInput<Observation>) | ({ kind: "lookup" } & PackageLookupInput<Observation, LookupInput>)) => {
        if (input.kind === "lookup") return { kind: input.kind, value: implement.lookup!(input) };
        return { kind: input.kind, value: implement.context(input) };
      }),
    } },
    presentation: { role: "presentation", operations: {
      present: operation(objectSchema({ observation: observationSchema, kind: { enum: ["rules", "play", "conversation", "results"] }, events: visibleEvents }), sceneRecipesSchema, implement.present),
    } },
  };
}
