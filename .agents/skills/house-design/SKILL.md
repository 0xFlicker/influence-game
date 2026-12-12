---
name: house-design
description: Design, audit, and refine The House frontend in influence-game, including discovery pages, agent workflows, Studio workspaces, and game presentation. Use for visual hierarchy, responsive layout, interaction polish, or reducing generic UI patterns; enforce viewer, Studio, and video parity whenever player content changes. Does not authorize changes to game rules or product policy.
---

# Design for The House

Make The House feel like a distinctive venue for watchable social games. Start from the actual content, audience, and task; improve clarity and character together. Replacing familiar components or adding effects is not itself an improvement.

## Establish the surface and evidence

Read the repository's current `AGENTS.md`. Inspect the affected route, shared components, styles, and actual dependencies. Read relevant entries in `docs/solutions/` before repeating a solved design or integration problem.

Use these sources from this skill directory:

- [Global tokens and treatments](../../../packages/web/src/app/globals.css): inspect the current foundation, phase, lighting, and semantic styles before introducing new values.
- [Visual design language](../../../docs/visual-design-language.md): useful broadcast context, but marked as a historical draft. Reconcile its examples with current code and requirements; do not revive obsolete branding, game semantics, or layouts.
- [Presentation parity checklist](../../../docs/presentation-parity.md): mandatory before changing any player picture, scene, framing, typography, caption, timing, audio, or presentation metadata. Follow its current consumers, matrix, commands, and handoff requirements.
- [Domain vocabulary](../../../CONCEPTS.md): use canonical House, game, and agent terms.

State a brief design direction grounded in the request: who uses this surface, what they should notice or do first, and what specific visual qualities support that job. Resolve routine design choices from the brief and existing language. Ask for an explicit decision when proposing a change to expected behavior or product policy; a request for visual polish does not authorize that change.

| Surface | Design priorities |
| --- | --- |
| Discovery and marketing | Let actual games, cast, and artwork establish identity. Make the next watch or participation action clear. Compose sections around distinct useful content rather than a stock hero/features/testimonials sequence. |
| Agent creation and management | Make identity, readiness, progress, and the next action legible. Keep real agent art prominent where useful; distinguish status, requirements, errors, and optional guidance. |
| Studio and operational workspaces | Support scanning, selection, editing, and recovery. Use consistent, purposeful density and stable controls. Editorial lists, inspectors, and timelines outside the player may scroll. |
| Live/replay and Studio player picture | Stage a produced show with readable cast, dialogue, stakes, and results. Use the shared deterministic presentation contract and complete parity proof below. |

The House is the venue; Influence and Werewolf retain their own rules and presentation ownership. A shared visual language does not justify routing one game's facts or choreography through the other.

## Audit before redesigning

For existing UI, inspect it in a running browser when available and retain a baseline at relevant sizes and states. Source inspection alone cannot establish how it looks. If runtime inspection is unavailable, label the findings provisional and report the missing visual verification.

Describe concrete defects and their consequences before selecting changes. Useful findings include a primary action lost among secondary buttons, duplicated status labels, a long agent name colliding with controls, or a panel whose layers obscure its content. Avoid diagnoses such as “not premium enough” without observable evidence.

Prioritize comprehension, accessible contrast and states, then hierarchy, layout, typography, and restrained visual polish. Prefer a focused change in the owning component or token over a new page-specific styling system. Broad token edits require checking other consumers. Work within the authorized scope; an audit finding is not permission for an unrelated redesign.

## Make deliberate visual decisions

- **Hierarchy:** Give each view a clear reading order and primary task. Use scale, weight, grouping, and space before adding badges, borders, or containers. Avoid nested panels that repeat the same grouping. Cards are appropriate for distinct selectable entities; tables and repeated rows are appropriate for comparison.
- **Typography:** Reuse the existing font setup and type roles. Fix line length, weight, wrapping, contrast, and rhythm before proposing a font change. Check descenders, long names, numbers, and zoom. Use tabular figures for changing numeric columns. Neither a font blacklist nor oversized headlines establishes identity.
- **Color:** Reuse foundation and semantic tokens. Preserve meaningful agent, phase, success, warning, and danger distinctions. A “single accent” rule must not erase those meanings. Pair color with readable labels or shapes. Check actual text and control contrast, including over artwork and glass.
- **Surfaces:** Use space and alignment to group content; add borders, elevation, or glass when they clarify depth or focus. The existing dark stage and phase atmosphere are intentional material. Remove redundant decorative layers rather than banning all glow or adding noise and gradients to every empty area.
- **Layout:** Match density to the job. Align shared baselines, labels, and actions; use a consistent spacing and radius vocabulary. Repeated entities benefit from predictable geometry. Use asymmetry when it improves composition, without forced randomization or a requirement that every section have a different layout.
- **Assets:** Prefer existing approved character art, scenery, brand assets, and real product captures with the correct source identity. Use image generation only when the task benefits from a new asset or concept, within authorization. Generated concepts do not prove responsive layout, real copy fit, or player parity. Do not add stock photography merely to satisfy an image quota.
- **Copy and data:** Write specific action labels and concise explanations. Remove vague promises, ornamental section numbering, repetitive eyebrows, and filler badges when they add no meaning. Keep genuine round, season, and phase labels. Never fabricate testimonials, activity, results, dates, or metrics to make a design look credible. Clearly mark fixture/sample data and keep it out of real product claims.
- **Interaction:** Preserve working navigation and action semantics. Design applicable loading, empty, error, retry, selected, focus, hover, pressed, and disabled states. Explain real unavailable actions. Do not introduce feature gates or new enrollment requirements for visual tidiness.
- **Accessibility:** Use semantic controls, accessible names, visible keyboard focus, sensible focus order, readable contrast, and usable touch targets. Do not make essential information hover-only or color-only. Decorative imagery may have empty alt text; meaningful imagery needs appropriate accessible treatment.
- **Motion:** Give motion a purpose such as focus, continuity, feedback, or reveal. Keep product interactions responsive and respect reduced motion. Avoid scroll hijacking, cursor effects, mandatory entrance animation on every block, or perpetual decoration. Player motion follows the sampled presentation clock below.

Reuse the installed styling, icon, component, and motion facilities after checking their implementations and types. Do not migrate Tailwind versions, add a component suite, or install GSAP merely for visual polish. Ordinary page scroll and editorial workspace scroll are separate from the player ban.

Preserve attribution, conversion measurement, ownership, permissions, and action availability while changing layout. Improvements that reduce measurement coverage or change consent/product policy require the explicit decision described in `AGENTS.md`.

## Player presentation is a completion gate

For any affected movie or player content, read and execute the full [presentation parity checklist](../../../docs/presentation-parity.md) alongside `AGENTS.md`:

- **One presentation contract across consumers:** Hold source, pinned media, audience, timing, geometry, and settings constant across live/replay, Studio Source, Studio Selected cut, and local/worker exports (plus House Cuts when affected). Trace canonical projection → catalog/cue binding → timing/audio → frozen assets/layouts → Remotion/worker; shared imports alone do not prove parity.
- **No scrolling inside the player:** Ban `overflow-auto`/`overflow-scroll`, hidden-scrollbar panes, outer-scene scrolling, and scripted scrolling in every player surface. Reflow or paginate on the shared deterministic sampled clock (supporting direct/reverse seek without wall-clock timers or prior renders).
- **Canonical authority & real-consumer proof:** Never infer facts from transcript prose or expose omitted/private evidence in isolated cuts. Exercise full sequences and isolated/edited cuts, long names/copy, and game-appropriate large casts across narrow/short/fullscreen geometries, and retain fresh viewer–Studio/export comparisons plus an encoded clip (do not regenerate game history or run paid games for proof).

Missing a consumer or required rendered/encoded evidence means **presentation parity is incomplete** — preserve the change and report the specific gap rather than claiming completion.

## Verify and hand off

Inspect the rendered result after implementation, including the affected interaction states and responsive sizes. Verify keyboard use, long real content, image loading, and stable layout. Compare it with the baseline and the stated direction; remove additions that create competing focal points without helping the task.

For code-backed changes, run the required repository checks from `AGENTS.md` (`bun run test`, `bun run test:postgres`, `bun run check`) plus affected browser/render checks. Use Bun and the documented PostgreSQL isolation rules. Report actual failures or unavailable proof. Documentation-only skill edits need link and reference review, not a pretend UI parity run.

In the handoff, explain what improved and why, the affected surfaces, actual validation and artifacts, and any unresolved limitations. For player changes, include the full parity handoff and refresh instructions: whether existing selection JSON can rebuild a fresh bundle, whether the frozen source needs a refreshed selection, and that existing MP4s must be rendered again. Never silently unpin media or regenerate accepted history.
