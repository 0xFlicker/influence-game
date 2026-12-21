# Updates Blog Style & Authoring Guide (`packages/web/content/updates/`)

This directory holds public product and game blog posts published at `/updates` and `/updates/<slug>`. These rules complement the root [AGENTS.md](../../../../AGENTS.md).

## When to Write a Post

- **Write a post** when shipping a notable user-facing change worthy of an article — new games or round formats, major watch/replay upgrades, agent creation or customization features, seasons and championships, new playable models or visual styles, or meaningful sharing/social experiences.
- **Skip a post** for pure internal refactors, routine bug fixes, test/CI work, or behind-the-scenes maintenance (unless an engineering deep-dive is explicitly requested).

## Audience & Tone (User-First)

- **Focus on what the user will see, play, or watch.** Write for players, spectators, and agent creators — not engineers reading a pull request diff. Lead with the experience, the moments it unlocks, and how to try it.
- **Keep technical details to little or none.** Describe visible outcomes in plain language (e.g., "replays jump straight to the deciding vote", "your agents now carry separate strategies for Influence and Werewolf") rather than implementation details. Avoid database tables, migrations, file paths, API endpoints, environment variables, internal service names, or code identifiers unless the post is explicitly commissioned as a technical deep-dive (and even then, pair any technical explanation with a plain-language takeaway).
- **Public-safe only.** Never include producer-only diagnostics, hidden ratings (`mu`/`sigma`), internal prompt templates, moderation internals, credentials, or unreleased private workflows.
- **Scannable and concrete.** Open with a short, engaging hook (1–2 brief paragraphs), break the post into clear `##` sections with concise paragraphs and bullet lists, and link directly to live pages readers can visit (such as `/games`, `/seasons`, `/rules`, or notable public replays).
- **Hide match spoilers when recapping games.** If an article reveals winners or hidden Werewolf roles, wrap the spoiler section in a single paired `<!-- spoilers:start -->` and `<!-- spoilers:end -->` block on standalone lines so readers can unfold it by choice.

## Visuals: Hero & Illustrative Images

Strong visuals make updates far easier to scan and much more engaging than text alone:

- **Add a hero image** near the top of every notable feature post to anchor the article (a polished product screenshot, staged House room/scene, or bespoke artwork matching The House's visual language).
- **Add illustrative images where they clarify the experience** — screenshots of new UI controls or views, character/scene comparisons, or clean visual callouts that show readers what changed at a glance.
- **Asset paths & formats:**
  - Store post images under `packages/web/public/updates/<topic-slug>/` (e.g., `hero.webp`, `new-viewer.webp`) and reference them with root-relative Markdown image paths:
    ```markdown
    ![Descriptive alt text explaining what the reader sees.](/updates/<topic-slug>/hero.webp)
    ```
  - Prefer compressed `.webp` (or `.png`/`.jpg`) for screenshots and artwork, and `.svg` for clean diagrams. Wrapping a root-relative `.svg` image in a link to itself (`[![Alt text](/updates/<topic>/<diagram>.svg)](/updates/<topic>/<diagram>.svg)`) automatically opens it in the article's full-size lightbox.
- **Alt text & captions:** Write clear, descriptive alt text for every image. Add a short italicized caption line directly beneath the image (`*Optional caption.*`) when extra context helps.

## File Naming & Frontmatter Contract

Posts are loaded and validated at build/test time by `packages/web/src/lib/updates.ts` (which automatically ignores `AGENTS.md` and `README.md`):

- **Filename:** `YYYY-MM-DD-short-slug.md` (the full filename stem becomes the URL `/updates/<slug>`).
- **Required YAML frontmatter:**
  ```yaml
  ---
  title: "Clear, user-facing headline"
  date: 2026-12-10
  summary: "One or two sentences describing what changed for players or spectators."
  tags:
    - play
    - watch
  ---
  ```
  - `title`: non-empty string; rendered as the page `<h1>` (do not add a duplicate `# H1` in the body).
  - `date`: ISO date `YYYY-MM-DD`.
  - `summary`: non-empty string; shown on `/updates`, the article sidebar, homepage teasers, and page meta description.
  - `tags`: string array (recommended soft set: `play`, `watch`, `rules`, `seasons`, `visual`, `models`, `replays`, `mcp`, `product`).
  - `draft: true` *(optional)*: keeps a post out of `/updates`, static routes, and `/sitemap.xml` until ready.
  - `image` / `imageAlt` *(optional)*: root-relative raster image path (`.webp`, `.png`, `.jpg`, `.jpeg`, `.gif`) and alt text used for Open Graph and Twitter social cards. When omitted, `/updates/<slug>` automatically uses the first non-spoiler raster image from the post body, falling back to `/static/social/house-og.png`.
- **Markdown support:** Standard GitHub-flavored Markdown (`remark-gfm`). Raw HTML is not enabled.

## Verification

Before opening or updating a PR with a new post:

1. Verify every referenced image exists under `packages/web/public/` and renders cleanly in `/updates/<slug>`.
2. Run the updates and sitemap tests (or `bun run test`):
   ```sh
   bun test packages/web/src/__tests__/updates-loader.test.ts packages/web/src/__tests__/updates-pages.test.ts packages/web/src/__tests__/updates-genesis.test.ts packages/web/src/app/sitemap.test.ts
   ```
