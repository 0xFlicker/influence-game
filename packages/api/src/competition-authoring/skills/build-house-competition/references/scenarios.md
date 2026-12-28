# Workspace scenarios

Use the actual actions and fields from your design. An opening with a lobby
and a subsequent bid might use this `tests/opening.json`.

```json
{
  "seed": "opening",
  "audience": {"kind":"seat","playerId":"p2"},
  "steps": [
    {"advance":true},
    {"reject":{"kind":"action","actorId":"p2","opportunityId":"bid1","action":{"kind":"Bid","amount":1}}},
    {"action":{"kind":"Bid","amount":1}}
  ],
  "expect": [
    {"path":["next","actorId"],"equals":"p2"},
    {"path":["observation","pot"],"equals":1}
  ]
}
```

Start with `{"steps":[]}`. Run `./house inspect tests/opening.json` for state,
events, next, observation, current actor context, lookups, result when terminal
and all scenes so far. Add steps to reach the next point of interest.
Use `./house test` for all tests/*.json or provide explicit paths. The optional
seed defaults to sample. The optional audience defaults to combined. Use
shared or a seat for narrower views. The inspector also prints internal state,
so check visibility in observation, actor context and scenes separately.

- `advance` completes a conversation phase or executes one automatic trigger.
  For Mingle, the workbench checks the policy, eligible seats, opening
  reserves, fresh phase ID and occurrence count. It previews a sample group
  line and sends `communication_completed` directly. A solo start previews
  a possible pair. No contestants are run.
- `action` applies a legal action for the current actor and opportunity.
- `reject` passes a full command to propose and requires invalid_action.
  It must fit the general schema. Try a wrong actor or unaffordable purchase.
- `{"lookup":"fit","input":{"column":4,"row":3}}` exercises an available tool
  using the current actor's observation. Read its result in lookups.
  For Mingle, this uses game checks declared in the policy and the selected
  eligible seat's observation, defaulting to the first eligible player.
- Each transition checks replay and scene shape. Optional expect entries
  compare exact JSON by path in the final inspector output. Use string
  indices for arrays. Assert the computed scores and result explicitly.
- `./house scenes` without arguments returns the opening. With a scenario it
  returns preview data for every moment including that scenario's last step.
  Preview page numbers start at 1. Use the reported page count to inspect
  play and results. `./house probe present` also yields previewable recipes.
