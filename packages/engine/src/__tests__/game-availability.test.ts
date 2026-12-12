import { expect, test } from "bun:test";
import { enabledGameKinds, isOrdinaryGameKind } from "../game-availability";
test("the deployment catalogue accepts only explicit game kinds",()=>{
  expect(enabledGameKinds("influence,werewolf")).toEqual(["influence","werewolf"]);
  expect(enabledGameKinds(" werewolf,werewolf ")).toEqual(["werewolf"]);
  expect(enabledGameKinds("influence")).toEqual(["influence"]);
  expect(enabledGameKinds("")).toEqual([]);
  expect(()=>enabledGameKinds("werewulf")).toThrow("NEXT_PUBLIC_ENABLED_GAMES");
});

test("public game settings cannot advertise operator games or unknown kinds", () => {
  expect(() => enabledGameKinds("influence,puzzler,werewolf")).toThrow("NEXT_PUBLIC_ENABLED_GAMES");
  for (const kind of ["puzzler", "future", undefined]) expect(isOrdinaryGameKind(kind)).toBe(false);
});
