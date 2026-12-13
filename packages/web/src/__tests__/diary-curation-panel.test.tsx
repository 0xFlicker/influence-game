import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdminSessionProvider } from "../app/admin/admin-session";
import { DiaryCurationPanel, type StudioDiaryCurationState } from "../app/admin/production/diary-curation-panel";

describe("DiaryCurationPanel", () => {
  it("renders all Diary Room entries with Live checkboxes, House backfill buttons, and canonical publish control", () => {
    const state: StudioDiaryCurationState = {
      gameId: "game-1",
      slug: "game-1",
      status: "completed",
      revision: 1,
      source: "house_backfill",
      publishedAt: "2026-12-13T00:00:00.000Z",
      publishedBy: "producer-1",
      totalExchanges: 2,
      liveCount: 1,
      exchanges: [
        {
          exchangeKey: "10:11",
          highlightId: "diary:1:FORMAT_RESOLVE:p1:1",
          questionTranscriptId: 10,
          answerTranscriptId: 11,
          publishedQuestionTranscriptId: 1000000010,
          publishedAnswerTranscriptId: 1000000011,
          originalQuestionTranscriptId: null,
          originalAnswerTranscriptId: null,
          playerId: "p1",
          playerName: "Atlas",
          isJuror: false,
          round: 1,
          precedingPhase: "FORMAT_RESOLVE",
          exchangeIndex: 1,
          questionText: "Atlas, were you lying to Lyra?",
          answerText: "Every word of it.",
          thinking: "Keep her calm.",
          timestamp: 1000,
          defaultAired: false,
          live: true,
        },
        {
          exchangeKey: "12:13",
          highlightId: "diary:1:FORMAT_RESOLVE:p2:1",
          questionTranscriptId: 12,
          answerTranscriptId: 13,
          publishedQuestionTranscriptId: 1000000012,
          publishedAnswerTranscriptId: 1000000013,
          originalQuestionTranscriptId: null,
          originalAnswerTranscriptId: null,
          playerId: "p2",
          playerName: "Lyra",
          isJuror: true,
          round: 1,
          precedingPhase: "FORMAT_RESOLVE",
          exchangeIndex: 1,
          questionText: "Lyra, how does the jury see Atlas?",
          answerText: "We see straight through him.",
          thinking: null,
          timestamp: 1020,
          defaultAired: false,
          live: false,
        },
      ],
    };

    const client = new QueryClient();
    client.setQueryData(
      ["admin", "default", "/api/admin/production/games/game-1/diary-highlights"],
      state,
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AdminSessionProvider scope="default">
          <DiaryCurationPanel gameId="game-1" gameStatus="completed" />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain("data-diary-curation-panel");
    expect(html).toContain("Canonical Rev 1 · House backfill");
    expect(html).toContain("Ask The House to pick");
    expect(html).toContain("Backfill &amp; publish");
    expect(html).toContain("Atlas, were you lying to Lyra?");
    expect(html).toContain("Lyra, how does the jury see Atlas?");
    expect(html).toContain("Juror");
    expect(html).toContain("Publish canonical Rev 2");
  });
});
