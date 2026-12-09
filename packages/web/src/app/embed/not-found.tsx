import { EmbedEmptyState } from "@/components/watch/embed-empty-state";

export default function NotFound() {
  return (
    <EmbedEmptyState
      eyebrow="The House"
      title="Replay unavailable"
      description="This match is private, unlisted, or does not exist."
      canonicalHref="https://thehouse.game/games"
      canonicalLabel="Browse public games ↗"
    />
  );
}
