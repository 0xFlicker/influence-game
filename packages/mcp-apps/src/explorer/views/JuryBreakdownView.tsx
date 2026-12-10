import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString } from "../../shared/data-helpers.js";
import { buildJuryBreakdownContext } from "../../shared/model-context.js";

function nameOf(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  return asString(rec?.name) ?? asString(rec?.playerName) ?? asString(rec?.id) ?? "Unknown";
}

export function JuryBreakdownView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const [attachedSlug, setAttachedSlug] = useState<string | null>(null);
  const gameRec = asRecord(data.game);
  const juryRec = asRecord(data.jury) ?? data;
  const finalVoteRec = asRecord(juryRec.finalVote);
  const gameId = asString(gameRec?.id) ?? asString(data.gameId);
  const slug = asString(gameRec?.slug) ?? asString(data.gameSlug) ?? gameId ?? "";
  const gameTitle = asString(gameRec?.title);
  const winnerId = asString(asRecord(juryRec.winner)?.id) ?? asString(asRecord(finalVoteRec?.winner)?.id);
  const winnerName = asString(asRecord(juryRec.winner)?.name) ?? asString(asRecord(finalVoteRec?.winner)?.name);

  const voteCounts = asArray(finalVoteRec?.voteCounts)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  const finalists = voteCounts.length > 0
    ? voteCounts.map(vc => {
        const player = asRecord(vc.player);
        const name = nameOf(player);
        const id = asString(player?.id);
        return {
          name,
          votes: asNumber(vc.votes) ?? 0,
          winner: (winnerId !== undefined && id === winnerId) || (winnerName !== undefined && name === winnerName),
        };
      })
    : asArray(juryRec.finalists).map(item => {
        const rec = asRecord(item);
        const name = nameOf(item);
        return {
          name,
          votes: asNumber(rec?.votes) ?? asNumber(rec?.voteCount) ?? 0,
          winner: rec?.winner === true || rec?.isWinner === true || (winnerName !== undefined && name === winnerName),
        };
      });

  const jurors = asArray(juryRec.perJurorVotes ?? juryRec.jurorVotes ?? juryRec.jurors ?? juryRec.votes)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  const narrativeHints = asArray(juryRec.narrativeHints)
    .filter((h): h is string => typeof h === "string");

  const maxVotes = Math.max(1, ...finalists.map(f => f.votes));

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Jury Vote Breakdown</h2>
            {gameTitle || slug ? <span className="subtle">{gameTitle ?? slug}</span> : null}
          </div>
          <div className="row">
            {nav.features.canCallTools && slug ? (
              <>
                <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                  Overview
                </button>
                <button type="button" className="btn" onClick={() => void nav.openTurningPoints(slug)}>
                  Turning Points
                </button>
              </>
            ) : null}
            {nav.features.canUpdateModelContext && slug ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const built = buildJuryBreakdownContext({
                    webOrigin: nav.webOrigin,
                    gameId,
                    slug,
                    gameTitle,
                    winnerName,
                    finalists,
                    jurorVotes: jurors.map(juror => ({
                      juror: nameOf(juror.juror ?? juror.voter ?? juror.jurorName),
                      votedFor: nameOf(juror.finalist ?? juror.votedFor ?? juror.target),
                    })),
                  });
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedSlug(slug);
                    });
                }}
              >
                {attachedSlug === slug ? "Attached ✓" : "Ask about this"}
              </button>
            ) : null}
            {slug ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void nav.openReplay({ slug, title: gameTitle, gameKind: "influence" })}
              >
                Watch Replay
              </button>
            ) : null}
          </div>
        </div>

        {finalists.length > 0 ? (
          <div className="stack">
            {finalists.map(finalist => (
              <div key={finalist.name} className="stack" style={{ gap: "4px" }}>
                <div className="row-between">
                  <div className="row">
                    <strong>{finalist.name}</strong>
                    {finalist.winner ? <span className="pill pill-success">Winner</span> : null}
                  </div>
                  <strong>{finalist.votes} vote{finalist.votes === 1 ? "" : "s"}</strong>
                </div>
                <div className="tally-bar-track">
                  <div
                    className="tally-bar-fill"
                    style={{ width: `${Math.round((finalist.votes / maxVotes) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        ) : null}

        {narrativeHints.length > 0 ? (
          <div className="row">
            {narrativeHints.map((hint, idx) => (
              <span key={idx} className="pill">{hint}</span>
            ))}
          </div>
        ) : null}
      </div>

      {jurors.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Per-Juror Votes ({jurors.length})</h3>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Juror</th>
                  <th>Eliminated</th>
                  <th>Voted For</th>
                  <th>Signals</th>
                </tr>
              </thead>
              <tbody>
                {jurors.map((juror, idx) => {
                  const jurorName = nameOf(juror.juror ?? juror.voter ?? juror.jurorName);
                  const votedFor = nameOf(juror.finalist ?? juror.votedFor ?? juror.target);
                  const elimRound = asNumber(juror.jurorEliminatedRound);
                  const flags = asArray(juror.relationshipFlags ?? juror.flags)
                    .map(f => (typeof f === "string" ? f : asString(asRecord(f)?.label)))
                    .filter((f): f is string => Boolean(f));
                  const rationale = asString(juror.rationale) ?? asString(juror.summary);

                  return (
                    <tr key={`${jurorName}-${idx}`}>
                      <td><strong>{jurorName}</strong></td>
                      <td className="subtle">{elimRound !== undefined ? `R${elimRound}` : "—"}</td>
                      <td><span className="pill pill-info">{votedFor}</span></td>
                      <td>
                        <div className="stack" style={{ gap: "4px" }}>
                          {flags.length > 0 ? (
                            <div className="row">
                              {flags.map(flag => (
                                <span key={flag} className="pill">{flag.replace(/_/g, " ")}</span>
                              ))}
                            </div>
                          ) : null}
                          {rationale ? <p className="prose-block subtle">{rationale}</p> : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}
