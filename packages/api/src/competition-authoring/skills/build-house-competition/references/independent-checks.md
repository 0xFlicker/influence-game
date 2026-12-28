# Independent checks

Work from the frozen design and rules. No implementation, scripted match,
model output, expected hash or environment-specific identifier is needed.
Use the SDK operations as data. A supported audit has verdict `supported`,
empty findings, each frozen rule ID exactly once in ruleIds, one or more
human examples with unique IDs, description and expected outcome, and
4–16 fixtures covering all frozen rules. Explain actual arithmetic in examples.

Fixtures have a unique id, a nonempty subset of ruleIds, and 1–20 ordered
steps. Each step has a unique id in its fixture, operation, inputJson (one
object encoded as a JSON string), bindings (possibly []), and expect.
No variables or templates in inputJson. Paths consist of own keys or array
index strings. [] addresses the whole output. Each output expectation uses
1–16 assertions. Encode equals values as JSON text, including strings.
Use absent only for an omitted field. Assert null and empty arrays with equals.

Check the gameplay consequence, including what choices are legal and who can
see an event. Avoid equality on instructions, complete scene layouts and other
copy. Prefer one assertion per important fact. Use a legal move and an illegal
move to verify a decision. For exact decision or tool schema checks the SDK
returns JSON text. Encode that string as the equals value. Object key order
and spacing within the encoded schema do not affect equality.

For example, these two steps bind the initial state to next in a design
whose first pending step is communication.

```json
[
  {
    "id": "setup", "operation": "initialize", "inputJson": "{\"seed\":\"sample\"}", "bindings": [],
    "expect": {"kind":"output","assertions":[{"kind":"equals","path":["state","roster","0"],"valueJson":"\"p1\""}]}
  },
  {
    "id": "opening", "operation": "next", "inputJson": "{}",
    "bindings": [{"targetPath":["state"],"sources":[{"step":"setup","path":["state"]}],"combine":"value"}],
    "expect": {"kind":"output","assertions":[{"kind":"equals","path":["kind"],"valueJson":"\"communication\""}]}
  }
]
```

Only bind from an earlier successful step in the same fixture. Omit the target
field from inputJson. A nested target needs a literal parent object. Use
`combine:"value"` with exactly one source, e.g. bind
`["command","opportunityId"]` to next's `["opportunityId"]`. Or use
`combine:"concat"` to join arrays of events from initialization and a move.

## Required coverage across the suite

1. `initialize` with just a nonempty string seed and no bindings. The host
   injects the config, commission and string roster p1 through pN for
   the exact seatCount. Never predict an opaque random draw or internal digest.
2. `next` on a known state. On the wire decision actionSchema and tool inputSchema
   are JSON strings. A fixed channel kind is at windows[0].window.channels[0].kind.
   For Mingle, check `kind:"mingle"`, policyId, phaseId and eligible roster
   IDs. The House tests groups, ballots and whispers in a shared suite.
3. `propose` with a successful, consequential action and a separate rejected
   command with `{"kind":"error","code":"invalid_action"}`. Both commands must
   satisfy the operation schema. A wrong actor for an otherwise valid move is
   a good rejection. Submit communication_completed with the pending phaseId
   to advance a conversation. Literal states may isolate complex rules.
4. `observe` with state, audience and events. Check a specific authorized fact,
   and test a narrower audience before reveal when relevant. For an absent
   field use `{"kind":"absent","path":["observation","secret"]}`.
5. `replay` with a nonempty accepted event history and a concrete state check.
6. `result` with a complete literal terminal state from the design. Compute
   score and tie order yourself. Assert equals at `["orderedPlayerIds"]` with
   the entire ordered array, including for a selection.

When specified by design, check `present` on bound observation and visibleEvents
as events. Assert a meaningful play or destination. The optional `compose_context`
operation wraps context or lookup inputs with `kind:"context"` or `kind:"lookup"`
and returns `{kind,value}`. For a bad query expect error code `invalid_query`.
Never ask a package to simulate a player decision. Recheck coverage and field
names before returning the complete audit.
