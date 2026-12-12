import { expect, test } from "bun:test";
import { readPuzzlerSourceResponse } from "./source-read";

test("ending a Watch session aborts its preparation wait without requesting more data", async () => {
  const controller = new AbortController();
  let requests = 0;
  const read = readPuzzlerSourceResponse(async () => {
    requests++;
    return Response.json({ status: "preparing", retryAfterMs: 20_000 }, { status: 202 });
  }, controller.signal);
  await Bun.sleep(1);
  controller.abort(new Error("Left Watch"));
  await expect(read).rejects.toThrow("Left Watch");
  expect(requests).toBe(1);
});

test("invalid preparation responses fail and authorization errors reach the caller", async () => {
  await expect(readPuzzlerSourceResponse(async () => Response.json({ status: "preparing", retryAfterMs: 0 }, { status: 202 }))).rejects.toThrow("Invalid Puzzler");
  const denied = new Response(null, { status: 403 });
  expect(await readPuzzlerSourceResponse(async () => denied)).toBe(denied);
});
