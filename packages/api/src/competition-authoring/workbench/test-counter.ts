// A test-only counter exercises the host contract without loading a real game or a database.
export const counter = sampleCounter(false);

export function counterDraft(source = sampleCounter(true)) {
  const entries = { rules: "rules.ts", context: "context.ts", presentation: "presentation.ts" };
  const sourceFiles = [{ path: "counter.ts", content: source },
    ...Object.entries(entries).map(([key, path]) => ({ path, content: `import { modules } from "./counter"; export default modules.${key};` }))];
  return { entries, sourceFiles: sourceFiles.sort((a, b) => a.path.localeCompare(b.path)) };
}

export function sampleCounter(increasing: boolean) {
  const initial = increasing ? "0" : "config.tokenValue";
  const final = increasing ? "2" : "0";
  return `
import { packageOperations } from "./competitions/package-contract";
import { CompetitionRuntimeError } from "./competitions/protocol";
import { objectSchema } from "./competitions/schemas";
const number = {type:"integer"};
const state = objectSchema({tokens:number});
const action = objectSchema({kind:{const:"take"}});
const empty = objectSchema({});
export const modules = packageOperations({
  configSchema:objectSchema({tokenValue:number}), stateSchema:state, observationSchema:state,
  eventSchema:state, actionSchema:action, automaticSchema:{type:"null"},
  lookupInputSchema:empty, lookupResultSchema:state,
  implement: {
    initialize: ({config}) => ({state:{tokens:${initial}},events:[{tokens:${initial}}]}),
    next: ({state}) => ${increasing ? "!" : ""}state.tokens ? {kind:"decision",actorId:"p1",opportunityId:"turn",instructions:"Take",actionSchema:action,
      tools:[{id:"peek",label:"Peek",inputSchema:empty}]} : {kind:"terminal"},
    propose: ({command}) => {
      if (command.actorId !== "p1") throw new CompetitionRuntimeError("invalid_action", "Wrong actor");
      return {state:{tokens:${final}},events:[{tokens:${final}}]};
    },
    replay: ({events}) => ({state:events.at(-1)}),
    observe: ({state,audience}) => ({observation: audience.playerId === "p2" ? {tokens:-1} : state}),
    context: ({actorId}) => ({system:"Take",user:actorId,compactableHistory:[]}),
    lookup: ({observation}) => ({data:observation}),
    present: ({kind}) => [{kind,title:"Count",...(kind==="play"?{action:"Take"}:kind==="rules"?{rules:["Take"]}:{})}],
    result: () => ({orderedPlayerIds:${increasing ? '["p1","p2","p3","p4"]' : '["p1","p2"]'}})
  }
});
`;
}
