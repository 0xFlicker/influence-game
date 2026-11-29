---
title: Count reciprocal SAVEs during Save-or-Exit negotiations
date: 2026-11-29
module: Save-or-Exit
problem_type: logic_error
component: agent prompts
tags: [save-or-exit, prompts, coordination, ballots]
---

# Reciprocal SAVEs use both ballots

Players sometimes agreed to SAVE each other and counted an EXIT from one of the
same voters. A valid final ballot can still come from an impossible plan.

Put the one-ballot tradeoff in the locked-format pressure shared by Mingle,
alliance actions, and huddles. Each contestant contributes one action and one
target. A reciprocal SAVE uses both partners' ballots, so an EXIT in that plan
requires a different voter. Repeat the ballot limit in the ballot prompt, where
the exact schema already accepts one action and one target.

Outgoing-prompt tests cover all four decision surfaces. Assess live coordination
from fresh dialogue, alliance terms, and ballot reasoning alongside the accepted
ballots.
