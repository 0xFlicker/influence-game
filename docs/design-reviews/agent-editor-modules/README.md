# Agent editor before and after the module split

Chromium rendered the actual `/agents/create` route on a local Next server.
The baseline was `18224abcf`. The only intervening upstream change,
`562f0cf97`, edited documentation. Both runs used the same anonymous session
fixture and local assistant response. All four PNG pairs matched byte for byte.

To reproduce, reject optional cookies, enter “An exiled diplomat who keeps
receipts” in the character assistant and return the diplomat profile “Mira
Vale” with the reply “Mira builds trust at the risk of waiting too long. Does
she feel right?”. Wait for fonts, capture the character, select **Revise Name**
and capture the dialog. Check that the field contains the proposed name,
Cancel dismisses the dialog and the page has no horizontal overflow. Use
reduced motion, a hidden caret and the matching viewports below.

| View | Before | After |
| --- | --- | --- |
| Character · 1440 × 1000 | ![Desktop character before](before-character-1440.png) | ![Desktop character after](after-character-1440.png) |
| Character · 390 × 844 | ![Mobile character before](before-character-390.png) | ![Mobile character after](after-character-390.png) |
| Name · 1440 × 1000 | ![Desktop name dialog before](before-edit-1440.png) | ![Desktop name dialog after](after-edit-1440.png) |
| Name · 390 × 844 | ![Mobile name dialog before](before-edit-390.png) | ![Mobile name dialog after](after-edit-390.png) |

See the [editor guide](../../../packages/web/src/app/dashboard/agents/agent-editor/README.md)
for the draft, generation and submission tests. These comparisons cover local
rendering with a fixture. They use no paid calls or deployed data.
