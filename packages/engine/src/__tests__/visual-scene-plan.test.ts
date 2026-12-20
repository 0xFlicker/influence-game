import { expect, test } from "bun:test";
import { planVisualScene, sameVisualArrangement, visualRenderGroups, visualRoomCropGroups } from "../visual-scene-plan";
const cast = Array.from({ length: 12 }, (_, index) => ({ id: `p${index}`, name: `Player ${index}`, referenceArtifactId: `ref-${index}`, performanceInstructions: "Still and attentive" }));
const base = { roomId: "lobby" as const, backgroundArtifactId: "lobby-v1", cast };

test.each([8, 9, 10, 11, 12])("%i lobby occupants use disjoint room regions", count => {
  const plan = planVisualScene({ ...base, cast: cast.slice(0, count) });
  const groups = visualRoomCropGroups(plan);
  expect(groups).toHaveLength(count === 8 ? 2 : 3);
  expect(groups.every(group => group.length <= 4)).toBe(true);
  expect(groups.flat().map(p => p.playerId).sort()).toEqual(cast.slice(0, count).map(p => p.id).sort());
  expect(() => visualRoomCropGroups({ ...plan, placements: [...plan.placements.slice(1), plan.placements[1]!] })).toThrow("cover the frozen cast");
});

test("groups explicit allies, excludes absent identities and uses small render groups", () => {
  const plan = planVisualScene({ ...base, allianceGroups: [["p8", "p1", "p3", "absent"], ["p8", "p2"]] });
  expect(plan.allianceGroups).toEqual([["p8", "p1", "p3"], ["p2"]]);
  expect(new Set(plan.placements.filter((p) => ["p8", "p1", "p3"].includes(p.playerId)).map((p) => p.sectionId)).size).toBe(1);
  const groups = visualRenderGroups(plan);
  expect(groups.every((group) => group.length <= 4)).toBe(true);
  expect(groups.flat().map((p) => p.playerId).sort()).toEqual(cast.map((p) => p.id).sort());
});

test("preserves furniture positions while adding/removing occupants without capacity restrictions", () => {
  const previous = planVisualScene({ ...base, roomId: "mingle-1", cast: cast.slice(0, 4) });
  const next = planVisualScene({ ...base, roomId: "mingle-1", cast: cast.slice(1), previous });
  for (const placement of previous.placements.slice(1)) expect(next.placements).toContainEqual(placement);
  expect(next.placements).toHaveLength(11);
  expect(new Set(next.placements.map((p) => `${p.sectionId}:${p.position}`)).size).toBe(11);
});

test("cue changes alone do not invalidate a reusable scene; empty rooms require no render groups", () => {
  const previous = planVisualScene(base);
  const next = planVisualScene({ ...base, previous, cues: [{ playerId: "p1", cue: "Folds arms. Quiet." }] });
  expect(sameVisualArrangement(previous, next)).toBe(true);
  expect(sameVisualArrangement(previous, planVisualScene({ ...base, previous, cast: cast.slice(1) }))).toBe(false);
  expect(visualRenderGroups(planVisualScene({ ...base, cast: [] }))).toEqual([]);
});

test("tribunal uses one unified three-chair arc while finals still separate finalists from jurors", () => {
  const finalThree = cast.slice(0, 3);
  const previous = planVisualScene({ roomId: "tribunal", backgroundArtifactId: "tribunal-v2", cast: finalThree });
  expect(previous.roomVersion).toBe(2);
  expect(previous.placements.every((p) => p.sectionId === "tribunal-arc")).toBe(true);
  const next = planVisualScene({ roomId: "tribunal", backgroundArtifactId: "tribunal-v2", cast: finalThree, previous });
  expect(sameVisualArrangement(previous, next)).toBe(true);

  // Historical roomVersion: 1 Tribunal scenes using "address" / "listeners" sections preserve
  // original v1 section order ("address" before "listeners") even when placements are listener-first.
  const legacyTribunalPlan = {
    version: 1 as const,
    roomId: "tribunal" as const,
    roomVersion: 1,
    backgroundArtifactId: "tribunal-v1",
    cast: finalThree,
    placements: [
      { playerId: "p0", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p1", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p2", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
    allianceGroups: [],
    cues: [],
  };
  expect(visualRoomCropGroups(legacyTribunalPlan).flat().map((p) => p.playerId)).toEqual(["p2", "p0", "p1"]);
  // Large historical v1 Tribunal plan (>4 cast) also preserves address-before-listeners in visualRenderGroups.
  const largeLegacyTribunal = {
    ...legacyTribunalPlan,
    cast: cast.slice(0, 5),
    placements: [
      { playerId: "p0", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p1", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p2", sectionId: "listeners", position: "right seat", role: "participant" as const },
      { playerId: "p3", sectionId: "listeners", position: "foreground chair", role: "participant" as const },
      { playerId: "p4", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
  };
  expect(visualRenderGroups(largeLegacyTribunal).map((group) => group.map((p) => p.playerId))).toEqual([
    ["p4"],
    ["p0", "p1", "p2", "p3"],
  ]);
  expect(visualRoomCropGroups(largeLegacyTribunal).flat().map((p) => p.playerId)).toEqual(["p4", "p0", "p1", "p2", "p3"]);

  const finals = planVisualScene({ ...base, roomId: "finals", roles: { p0: "finalist", p1: "finalist" } });
  expect(finals.placements.filter((p) => p.sectionId === "finalists").map((p) => p.playerId)).toEqual(["p0", "p1"]);
});


test("scene plans preserve authored cue values without interpreting or reshaping them", () => {
  for (const cue of ["37", "", "  ", "false", "0", null]) {
    const plan = planVisualScene({ ...base, cues: [{ playerId: "p1", cue }] });
    expect(plan.cues).toEqual([{ playerId: "p1", cue }]);
  }
});
