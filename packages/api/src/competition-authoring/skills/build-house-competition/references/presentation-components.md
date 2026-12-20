# Puzzler presentation components

Return data for the requested moment. The shared player supplies the selected
room, artwork, names, accepted speech, results, layout, pagination and timing.
Omit `backgroundAssetId` so the host automatically maps `rules`/`play`/`results`/lobby
scenes to the package's custom `main_arena` and `group`/`whisper` conversations
to `side_lounge`/`whisper_alcove` (and `./house preview` renders cleanly). No JSX, labels for internal IDs,
timers, scripts, provider metadata or invented messages. Use plain English and
short action names in all viewer-facing text.

Every scene has `kind`, a short nonempty `title` and optional `playerLabels`,
an array of `{playerId,label}` with distinct actual roster IDs. Use labels for
assigned roles, sides or directions. Additional fields by kind are

- `rules` requires `rules: string[]` with one or more instructions in order.
  Optional `context` can show the starting position or example.
- `play` requires a short `action` and allows `actorId`, `text`, `main`,
  `context` and `inventory`. Put the current board in main and the concise
  effect in text on the same scene. Label the move, destination, cost or gain.
  Skip bookkeeping. Never cycle through inventory owners or replace the board
  with a text-only scene. Use additional scenes only for distinct visible plays.
- `conversation` allows `context` and `inventory`. Include a compact board,
  visible roles and inventories. The host filters labels and inventory owners
  to the actual participants and adds their dialogue.
- `results` allows `details` for a score breakdown consistent with the order.

Return exactly one scene for rules, conversation or results, including when
events is empty. Return zero or more play scenes. Each stands alone on seek.
Never require previous frames to explain a reveal or identify a player.

## Blocks

Use one block per main, context or details field. The inventory slot takes
only the inventory block. Optional fields below use TypeScript `?` notation.
Omit absent properties. Every playerId, ownerId or actorId must be on the roster.

- `{kind:"text",text:string}`
- `{kind:"table",columns:string[],rows:(string|number|null)[][]}` with
  nonempty headers and matching row lengths.
- `{kind:"grid",width,height,coordinates?:boolean,cells}`. Width and height
  are 1–32. Include a single mark per occupied or labeled zero-based cell
  `{column,row,ownerId?,label?,highlight?:boolean,terrain?:"barrier"|"goal",tokens?:[{playerId,label?}]}`.
  Tokens must be distinct within a cell. Provide visible symbols as well as
  colors. Use coordinates for addressed squares.
- `{kind:"zones",zones:[{label,value?,emphasis?:boolean,meter?:{value,target},entries:[{label,playerId?,value?}]}]}`.
  Use at least one zone. Labels and displayed values are strings. Meter
  value is a nonnegative number and target a positive number.
- `{kind:"inventory",owners:[{playerId,items:[{label,count?,appearance?}]}]}`.
  Supply all visible owners together, one row per owner, nonnegative integer
  counts, and optional `{kind:"card",suit:string}` or
  `{kind:"shape",cells:[{column,row}]}` appearances. Group equivalent cards
  by suit and count. Keep their individual trade references in the actor view.
- `{kind:"svg",viewBox:{width,height},title:string,elements:SceneSvgElement[]}`.
  Declarative custom vector board rendered inside a House-controlled board slot
  with zero browser JS execution. Use only validated safe vector primitives
  (`rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`, `text`,
  `g`) with finite numeric coordinates, bounded element counts, and no raw HTML,
  scripts, external `href`s, or event handlers. Use host-resolved semantic
  bindings (`seatColorOf: playerId`, `seatSymbolOf: playerId`,
  `seatNameOf: playerId`) so player colors, symbols, and cast names match The
  House theme automatically. Prefer `svg` for bespoke tracks, node graphs, hex
  maps, auctions, or card tables that do not fit a rigid grid.

For example, one accepted play can update a board and inventory together.

```ts
function buyScene(playerId, coins) {
  return [{
    kind: "play", title: "Market", actorId: playerId, action: "Buy",
    text: "Paid 2 coins for the last pass.",
    main: {kind:"zones",zones:[{label:"Passes",value:"Sold out",entries:[{playerId,label:"Buyer"}]}]},
    inventory: {kind:"inventory",owners:[{playerId,items:[{label:"Coins",count:coins}]}]}
  }];
}
```
