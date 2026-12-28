# Agent editor

Start at [AgentForm](../agent-form.tsx). The [creator](../agent-create-content.tsx),
[edit and strategy review page](../agent-edit-content.tsx), and
[entry preparation](../agent-entry-preparation.tsx) supply the draft scope,
initial agent, and save or cancel handlers. Each mounted form has its own
[workspace](use-editor-workspace.ts). Guided, Advanced, artwork, and review
read the same profile.

## Where to change behavior

| Change | Start here |
| --- | --- |
| Defaults, validation, review labels, field grouping | [Profile model](profile-model.ts) and [profile edits and undo](use-editor-profile.ts) |
| Sections, focus and tab navigation | [Mode](use-editor-mode.ts), [Advanced](advanced-editor.tsx), [character](character-fields.tsx), [strategy](strategy-fields.tsx), [appearance](appearance-fields.tsx) |
| Composer, targeted revisions, account creation | [Guided](guided-editor.tsx), [chat turns](use-guided-turns.ts), [authoring](use-profile-authoring.ts), [session](use-editor-session.ts) |
| Signup handoff and visual brief | [Visual reveal](use-visual-reveal.ts) and [onboarding](editor-onboarding.tsx) |
| Image status, selection, cancellation, portrait framing | [Generation jobs](use-generation-jobs.ts), [artwork commands](use-artwork.ts), [artwork UI](editor-artwork.tsx) |
| Resume, compare or discard a draft | [Draft commands](use-editor-draft.ts), [reads and conflicts](use-draft-recovery.ts), [writes](use-draft-writes.ts), [recovery panel](draft-recovery-panel.tsx) |
| Save, review, retry and user feedback | [Submission](use-submission.ts), [dialogs](editor-dialogs.tsx), [controls](editor-controls.tsx), [status](use-editor-status.tsx) |

## Adding a field

1. Update the shared profile contract and its limits. Add the default in
   `initialValues`, then update validation and `sameSnapshot`. For fields the
   assistant can change, TypeScript checks `reviewLabels` and
   `applyGeneratedCharacter` against `CharacterField`.
2. Put the control in its section and use `profile.edit` for user edits. Keep
   its label, focus target, validation message and privacy mask together.
   `advancedSections` defines tab order. Keep Influence and Werewolf strategy
   fields independent through validation, review, undo, and submission.
3. Classify the field for recovery. Profile fields merge independently.
   The image source, crop, head position, suggestion, and avatar form one
   selection. Update the [stored document guards and merge](draft-model.ts),
   [tab storage](../agent-editor-storage.ts), and submission payload as needed.
4. Exercise edit, undo, remount, conflict, and failed-save retry. Keep the
   original field values and conversation out of analytics and logs.

## Operational boundaries

- `editorTiming` in [draft-model.ts](draft-model.ts) sets browser deadlines
  and the autosave delay. The service owns generation limits and retries.
  A dropped connection should resume observation of the same request ID.
- Draft recovery and the [account image activity read](../agent-generations.tsx)
  run in parallel with the same database wake allowance. Keep text editable
  while checking activity. Enable image generation only after the initial
  read succeeds and no job blocks generation. A failed read offers **Retry**.
  Keep a signup reveal queued through that retry and abort reads on unmount.
- The anonymous allowance lookup and the first human check both establish a
  visitor cookie. Let the lookup finish before starting verification. On a
  failed lookup the server still checks the submitted message. Abort the
  lookup if the session changes. Keep the player's typed or queued idea.
- Wait for the signed-in account ID before loading a private draft. A public
  preview keeps its creation ID when it moves to that first account. Store
  later edits and artwork pointers under the account key. Retire the original
  public copy after the local save succeeds, provided it is still unchanged.
  Signing out or switching accounts unmounts the editor, including on the
  public creation page. Keep the first owner's recovery copy under its key.
  Call `assertAccount()` before a delayed mutation, including after any
  awaited lookup. It checks live browser credentials before a cross-tab
  notification reaches React and allows token rotation for the same owner.
- Wait for recovery before issuing account mutations. Queue versioned writes
  and ignore stale acknowledgements in the UI.
- A text edit and an image request may overlap. Each uses its own generation
  counter. Ignore completions after cancellation, unmount, or account change.
  Preserve the request pointer on uncertain outcomes. When retrying a stopped
  image, refresh Activity so the player can cancel it. Keep the observed job ID
  next to its abort controller and result, even without a local draft pointer.
- Every save flows through `submitDraft`. Persist the recovery snapshot before
  submitting. Reuse the submission ID for the same payload. Keep the creation
  ID across edits to that draft. Preserve unfinished artwork after saving text.

## Focused verification

Run from the repository root with local fixtures.

```sh
bun test --max-concurrency 1 \
  ./packages/web/src/__tests__/agent-editor-model.test.ts \
  ./packages/web/src/__tests__/agent-editor-storage.test.ts \
  ./packages/web/src/__tests__/agent-generations-polling.test.tsx \
  ./packages/web/src/__tests__/agent-form-draft-recovery.test.tsx \
  ./packages/web/src/__tests__/agent-form-gender.test.tsx \
  ./packages/web/src/__tests__/agent-creation-chat.test.tsx \
  ./packages/web/src/__tests__/public-agent-creation.test.tsx \
  ./packages/web/src/__tests__/campaign-entry.test.tsx
```

For browser coverage, start local PostgreSQL and run these files sequentially.
Each suite uses a disposable database and local provider fixtures. The workspace
and coaching suites use a production build with `INFLUENCE_E2E_WEB_MODE=production`.
The public signup suite starts its own development server because production
disables the simulated identity provider. Its [fixture](../../../../../../api/src/e2e/public-creator-fixture.ts)
uses local account and dashboard routes, silent voice samples, and deterministic
text and image responses. The browser intercepts the human check on every tab
and fails the test on unexpected external requests or failed API responses.

```sh
cd packages/api
DRIZZLE_MIGRATIONS_DIR=./drizzle INFLUENCE_E2E_WEB_MODE=production \
  bun test --config=../../bunfig.browser.toml --max-concurrency 1 \
  ./src/e2e/agent-workspace.e2e.test.ts \
  ./src/e2e/public-agent-creation.e2e.test.ts \
  ./src/e2e/owner-learning-werewolf.e2e.test.ts
```

Check the blank Guided composer before artwork exists. Model and voice controls
appear in Advanced and in Guided once artwork is ready. Use the Appearance
panel to keep editing during generation. Sending a blank prompt after creating
a character starts the separate full-screen reveal.
