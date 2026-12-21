import {expect, test} from "bun:test";
import {createHash} from "node:crypto";
import {decodeProductionExport, stableProductionJson, type ProductionExportDescriptor} from "./export";
import {decodeProductionFrameRange, decodeProductionSettings, normalizeProductionSettings} from "./settings";

test("frozen full, tagged, IDs and recipe descriptors retain the exact hashed payload", () => {
  const selections: ProductionExportDescriptor["selection"][] = [
    {mode:"full",thinking:true},
    {mode:"tagged",thinking:true,predicate:{tone:"sharp",cut:"youtube"},includeOpening:false,includeResult:true},
    {mode:"ids",thinking:true,ids:["moment-B","moment-A"]},
    {mode:"recipe",thinking:true,base:"full",policies:{speech:{mode:"none"},thinking:{mode:"any",labels:["fourth_wall","smart"]}}},
    {mode:"recipe",thinking:true,base:"full",policies:{speech:{mode:"all"}},scopes:[{unit:"round",index:3,phase:"FORMAT_MINGLE",roomId:"2"}],includeIds:["moment-A"],excludeIds:["moment-B"],excludeLabels:["mistake"]},
  ];
  for (const selection of selections) {
    const payload: Omit<ProductionExportDescriptor,"hash"> = {
      schema:"house.production-selection",version:1,gameId:"frozen-game",gameKind:"influence",audience:"public",
      sourceSnapshot:{throughEventSequence:42,publicationCutoff:"2026-10-09T12:00:00Z",sourceHash:"source-pin"},
      momentIds:["moment-A","moment-B"],selection,
      settings:{width:640,height:360,fps:30,reducedMotion:false,music:true,volume:.5,profile:{ending:"finish-score",overrides:{}}},
      copy:{title:"Frozen copy"},recordings:[],annotations:[{momentId:"moment-A",tags:{"label.smart":"true",cut:"youtube"},revision:2},{momentId:"moment-B",tags:{},revision:0}],
    };
    const hash = `sha256:${createHash("sha256").update(stableProductionJson(payload)).digest("hex")}`;
    const {hash: decodedHash,...decoded} = decodeProductionExport(JSON.parse(JSON.stringify({...payload,hash})));
    expect(decodedHash).toBe(hash);
    expect(stableProductionJson(decoded)).toBe(stableProductionJson(payload));
    expect(`sha256:${createHash("sha256").update(stableProductionJson(decoded)).digest("hex")}`).toBe(hash);
  }
});

test("settings.range validates integer frame bounds and omits unset range for legacy hash stability", () => {
  const base = {width:1280,height:720,fps:30,reducedMotion:false,music:true,volume:.3,profile:{ending:"finish-score" as const,overrides:{}}};
  const decodedLegacy = decodeProductionSettings(base);
  expect(decodedLegacy).toEqual(base);
  expect("range" in decodedLegacy).toBe(false);
  expect(stableProductionJson(normalizeProductionSettings({...base,range:undefined}))).toBe(stableProductionJson(base));

  const ranged = {...base,range:{fromFrame:45,untilFrame:360}};
  expect(decodeProductionSettings(ranged)).toEqual(ranged);
  expect(decodeProductionFrameRange({fromFrame:0,untilFrame:1})).toEqual({fromFrame:0,untilFrame:1});
  const payload: Omit<ProductionExportDescriptor,"hash"> = {
    schema:"house.production-selection",version:1,gameId:"ranged-game",gameKind:"influence",audience:"public",
    sourceSnapshot:{throughEventSequence:42,publicationCutoff:"2026-10-09T12:00:00Z",sourceHash:"source-pin"},
    momentIds:["moment-A"],selection:{mode:"full",thinking:false},settings:ranged,
    copy:{},recordings:[],annotations:[{momentId:"moment-A",tags:{},revision:0}],
  };
  const hash = `sha256:${createHash("sha256").update(stableProductionJson(payload)).digest("hex")}`;
  expect(decodeProductionExport({...payload,hash}).settings.range).toEqual({fromFrame:45,untilFrame:360});

  for (const badRange of [
    null,
    [],
    {fromFrame:-1,untilFrame:10},
    {fromFrame:10,untilFrame:10},
    {fromFrame:15,untilFrame:10},
    {fromFrame:0.5,untilFrame:10},
    {fromFrame:0,untilFrame:10.5},
    {fromFrame:0,untilFrame:Number.POSITIVE_INFINITY},
    {fromFrame:0,untilFrame:10,extra:1},
    {fromFrame:"0",untilFrame:10},
  ]) {
    expect(() => decodeProductionSettings({...base,range:badRange})).toThrow();
  }
});
