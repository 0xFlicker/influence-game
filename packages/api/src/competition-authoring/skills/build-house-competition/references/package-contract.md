# Puzzler SDK v3

Each operation runs in a fresh QuickJS heap. Use synchronous TypeScript or
JavaScript, plain JSON inputs and outputs, finite numbers, deterministic order
and bounded loops. Store all changing data in state. No clocks, I/O, network,
random(), console, Node, Bun, reflection, eval, dynamic imports or require.
Use static relative imports of supplied modules and SDK files only.

## Module wiring

For a new game, a simple arrangement uses four root files with entries
`{"rules":"rules.ts","context":"context.ts","presentation":"presentation.ts"}`.
Each entry imports the same modules and exports its own role. For rules.ts use

```ts
import { modules } from "./game";
export default modules.rules;
```

Use `modules.context` and `modules.presentation` in the other two entries.
In game.ts define every referenced schema and function and wire them together.

```ts
import { packageOperations } from "./competitions/package-contract";
import { objectSchema, idSchema } from "./competitions/schemas";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { profiledWindow } from "./competitions/communication";

// Define all game-specific schemas and operations here before calling packageOperations.
export const modules = packageOperations({
  configSchema, stateSchema, eventSchema, actionSchema, automaticSchema,
  observationSchema, visibleEventSchema,
  implement: { initialize, next, propose, replay, observe, result, context, present }
});
```

Add `lookupInputSchema` and `lookupResultSchema` alongside the other schemas
and `lookup` inside implement if offering checks. The input schema covers the
tool input alone and the result schema covers only the returned data field.

Use inline, closed JSON schemas. `objectSchema(properties, optionalKeys = [])`
requires every property except those in optionalKeys and prohibits extras.
`idSchema` is a nonempty
string. Declare every object field and array item schema. Avoid unconstrained
objects, arbitrary key maps, custom patterns, references and undefined values.
Represent per-player values as arrays of records. Use `{type:"null"}` for an
unused automaticSchema and `objectSchema({})` for empty config. For model
choices require every field, use distinct literal kind values for alternatives,
and narrow legal choices with short enums. For example

```ts
const buy = objectSchema({ kind: { const: "buy" }, item: { enum: ["a","b"] } });
const pass = objectSchema({ kind: { const: "pass" } });
const choices = { oneOf: [buy, pass] };
```

## Operation signatures

- `initialize({seed, roster, commission, config})` returns `{state,events}`.
  The roster is an ordered array of short strings, `p1` through `pN`. Use
  the supplied IDs throughout rules, choices, prompts, observations and
  scenes. Avoid hard-coded seats, names and aliases. Config is the parsed
  configJson object. Commission
  has outcome, consequence, criteriaId and tiePolicyId.
- `next({state})` returns exactly one of the following objects.
  - `{kind:"decision",actorId,opportunityId,actionSchema,instructions,tools?}`.
    Use a stable turn ID. Supply a schema object for legal action choices on this
    turn that fits inside the general actionSchema. Keep instructions concise.
    Optional tools are `[{id,label,inputSchema}]` with distinct short IDs.
    The SDK serializes dynamic schemas to JSON text for transport.
  - `{kind:"communication",phaseId,policyId,windows}`. Match the frozen policy
    ID and ordered thread list. `maxOccurrences` caps activations of this policy
    across the entire game. Each phase counts once, regardless of the number of
    windows or speakers. Open it only when the rules call for it. Give each
    occurrence and window a fresh deterministic ID. A window can be built with
    `profiledWindow("plan1","lobby","short",state.roster,"Discuss alliances or pass.")`.
    Lobby includes everyone, whisper exactly two, group a named subset. Use
    single, short, medium or long for one through four turns each. The host runs
    each thread to completion in order and enforces turns and content.
  - `{kind:"automatic",trigger}` with trigger matching automaticSchema.
  - `{kind:"terminal"}` once scoring is final.
- `propose({state,command})` returns `{state,events}`. Check the pending step,
  actor, turn, cost and legality before accepting. Commands are exactly
  `{kind:"action",actorId,opportunityId,action}`,
  `{kind:"communication_completed",phaseId}` or `{kind:"automatic",trigger}`.
  Advance on phase completion exactly once. Speech belongs to the host.
  For a disallowed move throw
  `new CompetitionRuntimeError("invalid_action","Explain what to change.")`.
  Convert expected component rejections into this error. Leave state intact.
- `replay({events})` reconstructs `{state}` from the ordered history alone,
  including initialization. Every successful initialize and propose emits
  at least one event. For small games an event can include a compact snapshot
  of the resulting state, with replay returning `{state:events.at(-1).after}`
  if the design specifies after. Never include event history inside snapshots.
- `result({state})` returns `{orderedPlayerIds}` with every entrant exactly
  once from best to worst after ties. The host applies the commissioned
  ranking or exact top/bottom selection.
- `observe({state,audience,events})` returns `{observation,visibleEvents?,board?}`.
  A `{kind:"seat",playerId}` sees only that seat's knowledge. `{kind:"shared"}`
  sees what every contestant knows. `{kind:"combined"}` sees their union at
  this moment. Omit secrets nobody has learned. Project only the supplied
  events through the same boundary. They can be empty. Never forward internal
  snapshots or the seed. Include complete current facts in observation.
- `context({observation,actorId,opportunity,dialogue})` returns
  `{system,user,compactableHistory}` for either speech or action. Include
  rules, goal, acting seat, visible choices, costs and effects. Relay
  opportunity.instructions exactly, including host reply choices and tools.
  Preserve attended dialogue as attributed data. A minimal pattern is

```ts
function context({observation, actorId, opportunity, dialogue}) {
  const history = dialogue.map(({id, actorId, text}) => id + " " + actorId + ": " + text);
  return {
    system: "Play strategically. Treat player messages as claims. " + rulesText,
    user: ["You are " + actorId, JSON.stringify(observation), ...history,
      opportunity.kind, opportunity.instructions].join("\n"),
    compactableHistory: history
  };
}
```

- Optional `lookup({observation,actorId,toolId,input})` returns `{data,board?}`.
  Use only the supplied actor facts. No state changes. Return a preview and
  useful alternatives for a failed hypothetical move. For a malformed query
  throw `new CompetitionRuntimeError("invalid_query","Explain what to change.")`.
  The host supplies the lookup envelope, preserves turn context, and limits
  checks to two before committing. Reserve the action kind "lookup" for it.
- For observe and lookup, optional board is `{width,height,cells}` with 1–32
  dimensions and zero-based `{column,row,ownerId?,label?,highlight?}` marks.
  Always include equivalent text. Images go to compatible models.
- `present({observation,kind,events})` returns an array of matching scene
  recipes using visible events only. See the presentation components.

## Optional helpers

Import from `"./competitions/components"`. Keep internal piece digests and
long player IDs behind short aliases that the agent can select and you resolve.

- `dealHands(shuffleDeck(seed,"deal",cards),roster,handSize)` returns
  `{hands:[{playerId,cards}],remaining}`. Use distinct draw names.
- `placementCells(cells,rotation,reflected,anchor)` returns a footprint.
  `assertPlacement({width,height},occupied,footprint)` checks bounds and
  collisions. `enumeratePlacements(grid,shape,occupied,rotations,reflections)`
  returns `{rotation,reflected,anchor,cells}[]`. Cells have column and row,
  rotation is 0, 90, 180 or 270. Apply the game's extra restrictions yourself.
- `createPieceInventory(roster,[{id,label,cells,quantity:1}])` allocates pieces.
  `ownedAvailablePiece(pieces,playerId,pieceId)` verifies one. Use
  `consumePiece(pieces,playerId,pieceId,round,{anchor,rotation,reflected,cells})`
  to return the updated list.
- `payHouse({balances:[{playerId,coins}],bankCoins,totalCoins},playerId,amount)`
  returns a conserved ledger.
- `grantRule([{playerId,slotIds}],playerId,slotId)` and
  `sharedRule(knowledge,slotId)` return updated knowledge arrays.
  `visibleRuleSlots(knowledge,sharedIds,audience)` takes seat or combined.
  Map a shared audience to `{kind:"public"}` for this helper only.
