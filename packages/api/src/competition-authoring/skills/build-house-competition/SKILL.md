---
name: build-house-competition
description: Implement or repair a frozen Puzzler game in the House SDK v3 QuickJS sandbox. Return an editable source draft for independent qualification.
---

# Build a House competition

Follow the [package contract](references/package-contract.md) and
[presentation components](references/presentation-components.md). The hosted
worker includes both in the prompt. A separate reviewer prepares
[independent rules checks](references/independent-checks.md) before implementation.

1. Trace the frozen design from setup through the last legal action. Keep its
   field names, configuration, turn sequence, communication policies, audience
   boundaries, score math and tie order exact. Check that every phase can end.
2. Implement deterministic rules, actor context and scenes. Keep the board,
   inventory and each actor's options understandable in both text and pictures.
   Use supplied libraries where useful. Contestants choose their own moves and
   speech. Never add scripted play, test-seed branches or provider calls.
3. Check a legal move, an illegal move, replay of the accepted events, a narrower
   seat view, a revealed fact and a tie against the written design. On repair,
   fix the cause in the source. Preserve all unaffected behavior.
4. Return one JSON object with `entries` (distinct rules, context, presentation
   file paths) and `sourceFiles` (an array of `{path,content}` with the complete
   UTF-8 code of every module). Use relative .ts or .js paths starting at the
   source root, without a `source/` prefix. Include no Markdown fences, manifests,
   fixtures, ZIP, checksums, generated media or package dependencies.

The host builds the archive and runs the checks in isolation. An operator can
then try a live playtest and review it before releasing the version.
