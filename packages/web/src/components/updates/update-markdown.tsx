import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { UpdateMarkdownAnchor, UpdateMarkdownParagraph } from "./update-markdown-anchor";

// Exact standalone markers let editors fold one section without enabling raw HTML.
const SPOILER_MARKER = /^<!-- spoilers:(start|end) -->\r?$/m;

function Markdown({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{ a: UpdateMarkdownAnchor, p: UpdateMarkdownParagraph }}
    >
      {source}
    </ReactMarkdown>
  );
}

export function UpdateMarkdown({ body }: { body: string }) {
  const parts = body.split(SPOILER_MARKER);
  if (parts.length === 1) return <Markdown source={body} />;

  const [before, start, spoilers, end, after] = parts;
  if (parts.length !== 5 || start !== "start" || end !== "end" || !spoilers.trim()) {
    throw new Error("An update's spoiler section requires one nonempty, paired start/end block");
  }

  return (
    <>
      <Markdown source={before} />
      <details className="rounded-lg border border-white/25 px-4 py-3">
        <summary className="cursor-pointer font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-white">
          Reveal results and Werewolf spoilers
        </summary>
        <div className="space-y-4 pt-2">
          <Markdown source={spoilers} />
        </div>
      </details>
      <Markdown source={after} />
    </>
  );
}
