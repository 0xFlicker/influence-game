import { expect, test } from "bun:test";
import { cutFixtureReports, cutInfluenceFixture } from "../house-cuts/fixtures";
import { influenceCutSource } from "../house-cuts/influence-source";
import { validateCutSelection } from "../house-cuts/selection";
import { hydrateInfluencePublicationReplayHrefs, publishCutSelection } from "../house-cuts/publication";
const reports = await cutFixtureReports();
const selection = (report: typeof reports[number]) => ({ sourceHash: report.source.hash, windowId: "selection", candidates: [structuredClone(report.candidates[0]!.proposal)] });
test("House can rewrite, combine, overlap and explicitly select zero", () => {
  const report = reports[2]!;
  const value = selection(report);
  value.candidates[0]!.title = "A fresh editorial angle";
  value.candidates[0]!.quotes[0]!.excerpt = "An entertaining paraphrase.";
  value.candidates.push({ ...value.candidates[0]!, id: "another-angle" });
  expect(validateCutSelection(value, report).candidates).toHaveLength(2);
  expect(validateCutSelection({ ...value, candidates: [] }, report).candidates).toHaveLength(0);
  value.candidates.push({ ...value.candidates[0]!, id: "bad", sourceRefs: ["foreign-audience"] });
  expect(validateCutSelection(value, report).candidates).toHaveLength(2);
  expect(() => validateCutSelection({ ...value, candidates: [value.candidates[2]] }, report)).toThrow("No usable");
});
test("publication derives attribution and replay from frozen source, allowing paraphrases", () => {
  for (const report of reports.slice(0, 3)) {
    const value = selection(report);
    value.candidates[0]!.quotes[0]!.excerpt = "A polished exchange.";
    const publication = publishCutSelection(report, value, "version");
    expect(publication.cuts[0]!.quotes[0]!.text).toBe("A polished exchange.");
    expect(publication.cuts[0]!.quotes[0]!.name).toBeTruthy();
    expect(JSON.stringify(publication)).not.toMatch(/rationale|PRIVATE_|attempts|rejected|sourceHash/);
    const tampered = structuredClone(report);
    tampered.candidates[0]!.context = [];
    tampered.candidates[0]!.replayHref = "https://evil.test";
    expect(publishCutSelection(tampered, value, "version")).toEqual(publication);
    value.candidates[0]!.sourceRefs = ["foreign-audience"];
    expect(() => publishCutSelection(report, value, "version")).toThrow();
  }
});

test("read-path hydration resolves missing Influence moment links without altering quotes or historical unanchored cuts", () => {
  const report = reports[0]!;
  const publication = publishCutSelection(report, selection(report), "v1");
  expect(publication.cuts[0]!.replayHref).toBeNull();

  const influence = cutInfluenceFixture();
  const roundStart = influence.events.find(e => e.type === "round.started" && e.round === 1)!;
  const anchoredSource = influenceCutSource(
    influence.events,
    influence.dialogue.map(entry => ({ ...entry, firstDurableEventSequence: roundStart.sequence })),
    "fixture-influence",
  );
  const hydrated = hydrateInfluencePublicationReplayHrefs(publication, anchoredSource);
  expect(hydrated.cuts[0]!.replayHref).toBe(`/games/fixture-influence/replay/${roundStart.sequence}?cue=classic%3A1%3Adone`);
  expect(hydrated.cuts[0]!.quotes).toEqual(publication.cuts[0]!.quotes);
  expect(hydrated.cuts[0]!.sourceRefs).toEqual(publication.cuts[0]!.sourceRefs);
  expect(hydrated.cuts[0]!.participants).toEqual(publication.cuts[0]!.participants);

  // Already-resolved replayHref is preserved verbatim.
  const preserved = hydrateInfluencePublicationReplayHrefs(
    { ...publication, cuts: [{ ...publication.cuts[0]!, replayHref: "/games/fixture-influence/replay/99" }] },
    anchoredSource,
  );
  expect(preserved.cuts[0]!.replayHref).toBe("/games/fixture-influence/replay/99");

  // Historical unanchored source keeps replayHref: null.
  const unanchoredSource = influenceCutSource(influence.events, influence.dialogue, "fixture-influence");
  expect(hydrateInfluencePublicationReplayHrefs(publication, unanchoredSource)).toBe(publication);
});
