---
title: Snapshot Season-Scoped Daily Free Model Routes
date: 2026-11-29
category: architecture-patterns
module: Daily Free model routing
problem_type: architecture_pattern
component: service_object
severity: medium
applies_when:
  - changing a Daily Free season's contestant model route
tags: [season, daily-free, model-routing, provider-manifest, immutable-game-config]
related_components: [api, database, model-catalog, admin-ui]
---

# Snapshot Season-Scoped Daily Free Model Routes

The season owns an optional contestant provider manifest. A missing manifest means the season follows the shared model default. Admin changes and the scheduled draw serialize on the existing influence-season-free transaction lock, so a draw uses one complete saved route.

The draw copies the active season manifest into the new game's modelRouting.defaultManifest. The House route remains on the shared lifecycle default. Later season edits affect future draws; they do not rewrite routes already saved on games. Keep the season route read private to season managers, and validate it against the current provider catalog and lifecycle cutoffs before saving and again when creating the game.
