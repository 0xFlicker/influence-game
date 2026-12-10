import type { ExplorerNav } from "../types.js";
import { asArray, asNumber, asRecord, asString } from "../../shared/data-helpers.js";

interface BallotRow {
  voter: string;
  target: string;
  polarity: string | null;
  weight?: number;
}

function refName(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  return asString(rec?.name) ?? asString(rec?.id) ?? "Unknown";
}

function parseBallotList(raw: unknown): BallotRow[] {
  return asArray(raw)
    .map((item): BallotRow | null => {
      const rec = asRecord(item);
      if (!rec) return null;
      const weight = asNumber(rec.weight);
      return {
        voter: refName(rec.voter ?? rec.voterName ?? rec.actor),
        target: refName(rec.target ?? rec.targetName ?? rec.nominee),
        polarity: asString(rec.polarity) ?? null,
        ...(weight !== undefined ? { weight } : {}),
      };
    })
    .filter((row): row is BallotRow => row !== null);
}

export function RoundFactsView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const gameRec = asRecord(data.game);
  const slug = asString(gameRec?.slug) ?? asString(gameRec?.id) ?? "";
  const gameKernel = asString(gameRec?.gameKernel) ?? "format";
  const canonical = asRecord(data.canonicalGameFacts);
  const roundFacts = asRecord(canonical?.roundFacts);
  const round = asNumber(roundFacts?.round) ?? 1;
  const phase = asString(roundFacts?.phase);
  const playersRec = asRecord(roundFacts?.players);
  const alive = asArray(playersRec?.alive);
  const eliminated = asArray(playersRec?.eliminated);
  const shielded = asArray(playersRec?.shielded);

  const formatRec = asRecord(roundFacts?.format);
  const standardVote = asRecord(roundFacts?.standardVote);
  const powerRec = asRecord(roundFacts?.power);
  const councilRec = asRecord(roundFacts?.council);
  const endgameRec = asRecord(roundFacts?.endgame);

  const formatName = asString(formatRec?.formatName) ?? asString(formatRec?.formatId) ?? asString(formatRec?.selectedFormat);
  const ballotPresentation = asRecord(formatRec?.ballotPresentation);
  const ballotStatus = asString(ballotPresentation?.status);
  const rollCall = parseBallotList(ballotPresentation?.rollCall);
  const acceptedBallots = parseBallotList(formatRec?.acceptedBallots);
  const standardBallots = parseBallotList(standardVote?.votes ?? standardVote?.ballots);
  const empowerLedger = asArray(standardVote?.ledger)
    .map((item): { voter: string; target: string } | null => {
      const rec = asRecord(item);
      if (!rec || !rec.empowerTarget) return null;
      return {
        voter: refName(rec.voter),
        target: refName(rec.revoteEmpowerTarget ?? rec.empowerTarget),
      };
    })
    .filter((row): row is { voter: string; target: string } => row !== null);
  const ballots = rollCall.length > 0 ? rollCall : acceptedBallots.length > 0 ? acceptedBallots : standardBallots;

  // Build vote tally breakdown by target (+ polarity if present)
  const tallyMap = new Map<string, { target: string; save: number; exit: number; total: number; voters: string[] }>();
  for (const row of ballots) {
    const existing = tallyMap.get(row.target) ?? {
      target: row.target,
      save: 0,
      exit: 0,
      total: 0,
      voters: [],
    };
    const w = row.weight ?? 1;
    existing.total += w;
    if (row.polarity === "save") existing.save += w;
    else if (row.polarity === "exit") existing.exit += w;
    existing.voters.push(row.voter);
    tallyMap.set(row.target, existing);
  }
  const tallies = [...tallyMap.values()].sort((a, b) => b.total - a.total);
  const maxTally = Math.max(1, ...tallies.map(t => t.total));

  const formatEliminated = asArray(formatRec?.eliminated ?? standardVote?.eliminated ?? councilRec?.eliminated);
  const powerHolder = powerRec?.holder ? refName(powerRec.holder) : asString(powerRec?.winnerName);
  const nominees = asArray(councilRec?.nominees ?? powerRec?.nominees);

  const jumpRound = (nextRound: number) => {
    if (!slug || nextRound < 1 || !nav.features.canCallTools) return;
    void nav.openRoundFacts(slug, nextRound);
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Round {round} Stat Sheet</h2>
            <span className="pill">{gameKernel}</span>
            {formatName ? <span className="pill pill-info">{formatName}</span> : null}
            {phase ? <span className="pill">{phase}</span> : null}
          </div>
          <div className="row">
            {nav.features.canCallTools && slug ? (
              <>
                <button type="button" className="btn" disabled={round <= 1} onClick={() => jumpRound(round - 1)}>
                  ← R{Math.max(1, round - 1)}
                </button>
                <button type="button" className="btn" onClick={() => jumpRound(round + 1)}>
                  R{round + 1} →
                </button>
                <button type="button" className="btn" onClick={() => void nav.openGame(slug)}>
                  Overview
                </button>
                <button type="button" className="btn" onClick={() => void nav.openJuryBreakdown(slug)}>
                  Jury
                </button>
              </>
            ) : null}
            {slug ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void nav.openReplay({ slug, gameKind: "influence" })}
              >
                Watch Replay
              </button>
            ) : null}
          </div>
        </div>

        <div className="grid-stats">
          <div className="stat-tile">
            <div className="stat-label">Alive</div>
            <div className="stat-value">{alive.length}</div>
          </div>
          <div className="stat-tile">
            <div className="stat-label">Ballots Cast</div>
            <div className="stat-value">{ballots.length}</div>
          </div>
          {shielded.length > 0 ? (
            <div className="stat-tile">
              <div className="stat-label">Shielded</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>
                {shielded.map(refName).join(", ")}
              </div>
            </div>
          ) : null}
          {formatEliminated.length > 0 ? (
            <div className="stat-tile">
              <div className="stat-label">Eliminated</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>
                {formatEliminated.map(refName).join(", ")}
              </div>
            </div>
          ) : null}
          {powerHolder ? (
            <div className="stat-tile">
              <div className="stat-label">Power Holder</div>
              <div className="stat-value" style={{ fontSize: "14px" }}>{powerHolder}</div>
            </div>
          ) : null}
        </div>
      </div>

      {tallies.length > 0 ? (
        <div className="card stack">
          <div className="row-between">
            <h3 className="subsection-title">Vote Tally Breakdown</h3>
            {ballotStatus ? <span className="pill">{ballotStatus}</span> : null}
          </div>
          <div className="stack">
            {tallies.map(entry => (
              <div key={entry.target} className="stack" style={{ gap: "4px" }}>
                <div className="row-between">
                  <div className="row">
                    <strong>{entry.target}</strong>
                    {entry.save > 0 ? <span className="pill pill-success">+{entry.save} save</span> : null}
                    {entry.exit > 0 ? <span className="pill pill-danger">{entry.exit} exit</span> : null}
                  </div>
                  <span className="subtle">
                    {entry.total} vote{entry.total === 1 ? "" : "s"} ({entry.voters.join(", ")})
                  </span>
                </div>
                <div className="tally-bar-track">
                  <div
                    className="tally-bar-fill"
                    style={{ width: `${Math.round((entry.total / maxTally) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {ballots.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Ballot Roll Call</h3>
          <div className="data-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Voter</th>
                  <th>Target</th>
                  <th>Polarity</th>
                </tr>
              </thead>
              <tbody>
                {ballots.map((b, idx) => (
                  <tr
                    key={`${b.voter}-${b.target}-${idx}`}
                    className={nav.features.canCallTools && slug ? "clickable-row" : undefined}
                    onClick={() => {
                      if (nav.features.canCallTools && slug) {
                        void nav.openTimeline(slug, b.voter);
                      }
                    }}
                  >
                    <td><strong>{b.voter}</strong></td>
                    <td>{b.target}</td>
                    <td>
                      {b.polarity ? (
                        <span className={b.polarity === "save" ? "pill pill-success" : "pill pill-danger"}>
                          {b.polarity}
                        </span>
                      ) : (
                        <span className="subtle">vote</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="card empty-state">
          <p className="muted">No ballots recorded for Round {round}.</p>
        </div>
      )}

      {empowerLedger.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Empower Vote Ledger ({empowerLedger.length})</h3>
          <div className="row">
            {empowerLedger.map((entry, idx) => (
              <span key={`${entry.voter}-${idx}`} className="pill">
                {entry.voter} → {entry.target}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {(nominees.length > 0 || eliminated.length > 0 || endgameRec) ? (
        <div className="card stack">
          <h3 className="subsection-title">Board Context</h3>
          {nominees.length > 0 ? (
            <div className="row">
              <span className="subtle">Nominees:</span>
              {nominees.map((n, i) => <span key={i} className="pill pill-warning">{refName(n)}</span>)}
            </div>
          ) : null}
          {alive.length > 0 ? (
            <div className="row">
              <span className="subtle">Alive ({alive.length}):</span>
              {alive.map((p, i) => (
                <button
                  key={i}
                  type="button"
                  className="btn btn-chip"
                  disabled={!nav.features.canCallTools || !slug}
                  onClick={() => { if (slug) void nav.openTimeline(slug, refName(p)); }}
                >
                  {refName(p)}
                </button>
              ))}
            </div>
          ) : null}
          {eliminated.length > 0 ? (
            <div className="row">
              <span className="subtle">Previously Out ({eliminated.length}):</span>
              {eliminated.map((p, i) => <span key={i} className="pill">{refName(p)}</span>)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
