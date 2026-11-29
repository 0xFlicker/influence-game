---
title: Preserve completed huddles and paginate the winner scene
module: Influence replay and presentation
problem_type: ui_bug
tags: [replay, huddles, publication, winner, studio, export]
---

# Historical huddle replay and winner pages

The completed `open-scarlet-moon` replay's presentation endpoint returned 500
because 26 committed, spectator-eligible huddle speech rows had no publication
slots. They were accepted before huddle speech acquired public slots. Canonical
history and the completion record remained intact. The error was not evidence
that the game itself needed repair or that the publication ledger should be
rewritten.

For a completed game only, the presentation reader admits these specific
spectator-eligible huddle rows when their turns are committed and the entire
final canonical prefix and publication ledger are due. It holds earlier phases
instead of exposing them prematurely. Missing publications on other dialogue and
all live delivery retain the existing integrity check. A focused PostgreSQL
regression exercises the live rejection, held final publication and completed
replay; it does not modify historical rows.

The Influence winner tableau previously put additional cast inside an
`overflow-y: auto` strip. The complete ranked gallery fits without scrolling
on roomy stages. The top three shown beside the winner use descending portrait
sizes. When the measured gallery needs more space, the player pages the other
finalists, jury and remaining cast in pairs on the sampled presentation clock.
The cue reserves at least five seconds per cast page, including export timing
overrides. The last page remains visible at the held ending. Viewer and export
use the same picture geometry without a permanent fullscreen controls inset;
temporary player controls remain chrome. Existing selections can rebuild fresh
bundles from their frozen sources; old bundles and encoded MP4s retain their
old layout and timing and must be rebuilt or rendered again.

Use shared heading and portrait rows when Jury and Rest of the cast sit side
by side. A wrapped heading must reserve the same height for both groups.
Align ranked portraits along their bottom edge and give their names a shared
starting line, including names that wrap or have a jury status underneath.
On tall portrait stages place the winner and tally above the full-width cast
so the headings and names can wrap naturally.

The jury recap can share the winner shot. It must inherit that shot's minimum
hold and pass the sampled clock into its standings. Otherwise the recap can
hold the first page for the entire reveal. Show the visible placement numbers
in the heading so it accurately describes the portraits on that page.
