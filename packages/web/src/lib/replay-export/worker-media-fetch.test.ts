import {expect,test} from "bun:test";
import {workerMediaFetch} from "./worker-media-fetch";

test("assigned workers scope private media while retaining public uploaded portraits and external media",async()=> {
  const requests:Request[]=[];
  const fetcher=Object.assign(async(input:Parameters<typeof fetch>[0],init?:RequestInit)=> {
    requests.push(new Request(input,init));return new Response();
  },{preconnect:fetch.preconnect});
  const scoped=workerMediaFetch(new URL("http://127.0.0.1:3000"),"job-id","execution-secret",new AbortController().signal,undefined,fetcher);
  await scoped("http://127.0.0.1:3000/api/admin/production/games/g/visual/artifacts/image");
  expect(new URL(requests[0]!.url).pathname).toBe("/api/internal/renders/job-id/media");
  expect(requests[0]!.headers.get("Authorization")).toBe("Bearer execution-secret");
  const draftHash="8".repeat(64);
  await scoped(`http://127.0.0.1:3000/api/agent-profiles/images/${draftHash}`);
  expect(new URL(requests[1]!.url).pathname).toBe("/api/internal/renders/job-id/media");
  expect(new URL(requests[1]!.url).searchParams.get("path")).toBe(`/api/agent-profiles/images/${draftHash}`);
  expect(requests[1]!.headers.get("Authorization")).toBe("Bearer execution-secret");
  for(const url of ["http://127.0.0.1:3000/api/uploads/local?key=portrait.webp","https://public.invalid/portrait.webp"]) {
    await scoped(url);expect(requests.at(-1)!.url).toBe(url);expect(requests.at(-1)!.headers.has("Authorization")).toBe(false);
  }
});

test("workerMediaFetch uses direct S3 presigned URLs without Bearer auth and falls back to capability proxy on 403",async()=> {
  const requests:Request[]=[];
  let failPresigned=false;
  const fetcher=Object.assign(async(input:Parameters<typeof fetch>[0],init?:RequestInit)=> {
    const req=new Request(input,init);
    requests.push(req);
    if(req.url.startsWith("https://s3.invalid/")) {
      return failPresigned
        ? new Response("expired",{status:403})
        : new Response(new Uint8Array([1,2,3]),{status:200,headers:{"Content-Type":"audio/mpeg"}});
    }
    return new Response(new Uint8Array([4,5,6]),{status:200,headers:{"Content-Type":"audio/mpeg"}});
  },{preconnect:fetch.preconnect});
  const clipPath="/api/admin/production/games/g/audio/v1?audience=public&thinking=on";
  const scoped=workerMediaFetch(
    new URL("http://127.0.0.1:3000"),
    "job-id",
    "execution-secret",
    new AbortController().signal,
    undefined,
    fetcher,
    { [clipPath]: { url: "https://s3.invalid/audio/v1.mp3", contentType: "audio/mpeg" } },
  );

  const directRes=await scoped(`http://127.0.0.1:3000${clipPath}`);
  expect(directRes.status).toBe(200);
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe("https://s3.invalid/audio/v1.mp3");
  expect(requests[0]!.headers.has("Authorization")).toBe(false);

  // Expired presigned URL transparently falls back to capability proxy with Bearer auth.
  failPresigned=true;
  const fallbackRes=await scoped(`http://127.0.0.1:3000${clipPath}`);
  expect(fallbackRes.status).toBe(200);
  expect(requests).toHaveLength(3);
  expect(new URL(requests[2]!.url).pathname).toBe("/api/internal/renders/job-id/media");
  expect(requests[2]!.headers.get("Authorization")).toBe("Bearer execution-secret");

  // Puzzler asset paths are also scoped through the job capability.
  await scoped("http://127.0.0.1:3000/api/puzzler/game-1/assets/room-main");
  expect(new URL(requests.at(-1)!.url).pathname).toBe("/api/internal/renders/job-id/media");
  expect(requests.at(-1)!.headers.get("Authorization")).toBe("Bearer execution-secret");
});
