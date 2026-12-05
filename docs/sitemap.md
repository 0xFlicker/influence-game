# Search sitemap

The web app generates `/sitemap.xml` on request from the main public entry points, enabled game collections, non-draft update articles, and the public seasons API. It also lists a `/games/[slug]/trailer` watch page and a Google video sitemap entry only when the completed game is public and its trailer has a ready published bundle. The trailer entry uses the stored publication time, measured duration, title, description, thumbnail, and public video URL. Unlisted, hidden, unfinished, and unpublished trailers are omitted. The sitemap request fails if either public API read fails rather than publishing an incomplete sitemap. Account, admin, and other private routes are omitted.

Individual games, player and agent profiles, and event pages are not enumerated. Search engines may discover public pages by following links, but the sitemap does not guarantee discovery.

After deploying, open `https://thehouse.game/sitemap.xml` and confirm a published trailer appears with its watch-page URL and `<video:video>` metadata. Submit `sitemap.xml` in the site's Google Search Console property if it is not already submitted. Use URL Inspection on a representative `/games/[slug]/trailer` page, run the live test, and request indexing. After Google recrawls the affected pages, validate the Video indexing report's fix. These steps request recrawling; they do not guarantee Google will index a watch page or its video. Do not change Search Console account settings as part of the code release.

Rules, results, and House Cuts expose canonical URLs for their content. Default highlights audiences are omitted from canonical links; selected cuts and the distinct Werewolf spoiler audience retain their parameters. The `/favicon.ico` URL redirects to the existing site icon.
