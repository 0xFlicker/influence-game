import { expect } from "bun:test";
import { unzipSync, strFromU8 } from "fflate";

// Exercise hosted session URLs, idempotency keys, the actual bundled workspace,
// and per-turn artifacts. No model or candidate code runs in the API process.
export function hostedTransport(drafts: unknown[]) {
  const workspaces: {
    id: string; brief: Record<string, unknown>; files: string[]; instructions: string;
    example?: unknown; matchReview?: unknown; presenter?: string;
  }[] = [];
  const messages: { session: string; key: string | null; body: string }[] = [];
  const closed: string[] = [];
  const turns = new Map<string, {id: string; session_id: string; status: string; usage: object}>();
  const results = new Map<string, unknown>();
  const page = (...data: object[]) => Response.json({ object: "list", data, has_more: false });
  const respond = async (req: Request) => {
    const url = new URL(req.url);
    const [, id, kind, artifact] = url.pathname.split("/agents/sessions")[1]!.split("/");
    if (req.method === "POST" && !id) {
      const { environment, agent, input } = await req.json() as {
        environment: { files: { data: string }[] }; agent: { instructions: string }; input?: unknown;
      };
      expect(input).toBeUndefined();
      expect(agent.instructions).toContain("./house submit");
      expect(environment).toMatchObject({ network: { access: "disabled" }, type: "openai_hosted" });
      const files = environment.files.map((f: { data: string }) => unzipSync(Buffer.from(f.data, "base64")));
      expect(Object.keys(files[0]!)).toContain("bin/house.js");
      expect(Object.keys(files[0]!)).toContain("bin/preview.js");
      const brief = JSON.parse(strFromU8(files[1]!["brief.json"]!));
      const project = files[1]!;
      const manifest = project["package.json"] ? JSON.parse(strFromU8(project["package.json"])) : null;
      const session = {
        id: "session_" + workspaces.length, brief, files: Object.keys(project), instructions: agent.instructions,
        example: project["example.json"] ? JSON.parse(strFromU8(project["example.json"])) : undefined,
        matchReview: project["match-review.json"] ? JSON.parse(strFromU8(project["match-review.json"])) : undefined,
        presenter: manifest ? strFromU8(project["source/" + manifest.entries.presentation]!) : undefined,
      };
      workspaces.push(session);
      return Response.json({ id: session.id });
    }
    if (!id) throw new Error("Expected a session ID");
    if (req.method === "DELETE") {
      closed.push(id);
      return Response.json({ deleted: true });
    }
    if (!kind) return Response.json({ status: "idle", agent: { model: "gpt-6.1-terra" }, spend_control: { consumed: null } });
    if (kind === "events" && req.method === "GET") {
      return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (kind === "events") {
      messages.push({ session: id, key: req.headers.get("Idempotency-Key"), body: await req.text() });
      const turn = { id: "turn_" + messages.length, session_id: id, status: "completed",
        usage: { input_tokens: 160, input_tokens_details: {cached_tokens: 12}, output_tokens: 80, output_tokens_details: {reasoning_tokens: 20} } };
      turns.set(id, turn);
      results.set(turn.id, drafts.shift());
      return new Response(null, {status: 202});
    }
    const turn = turns.get(id);
    if (kind === "turns") return turn && url.searchParams.get("after") !== turn.id ? page(turn) : page();
    if (kind === "items" || kind === "traces") return page();
    if (turn && kind === "artifacts") {
      if (!results.has(turn.id) || results.get(turn.id) === undefined) return page();
      if (artifact) return Response.json(results.get(artifact));
      return page({ id: turn.id, turn_id: turn.id, path: "/workspace/outputs/draft.json", size_bytes: 4000 });
    }
    throw new Error("Unexpected managed Codex endpoint");
  };
  return { workspaces, messages, closed, respond };
}
