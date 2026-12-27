import { AgentSeat } from "./agent/continuity";
import { getAllianceAction } from "./agent/decisions/alliances";
import {
  getAllianceHuddleTurn,
  getIntroduction,
  getLobbyMessage,
  takeMingleTurn,
} from "./agent/decisions/conversation";
import { getDiaryEntry, getEliminationMessage } from "./agent/decisions/diary-exit";
import {
  getAccusation,
  getClosingArgument,
  getDefense,
  getEndgameEliminationVote,
  getJuryAnswer,
  getJuryQuestion,
  getJuryVote,
  getOpeningStatement,
  getPlea,
} from "./agent/decisions/endgame";
import { breakFormatEliminationTie, getBouncePointer, getSafetyBounceVote } from "./agent/decisions/format-targets";
import {
  getEvenVotesBallot,
  getMajorityEliminationBallot,
  getRestrictedHistoryBallot,
  getSaveOrEliminateBallot,
  getVoteBombBallot,
  pickRoundFormat,
} from "./agent/decisions/formats";
import { getWhispers, sendRoomMessage } from "./agent/decisions/messages";
import { getMingleIntent, getRumorMessage } from "./agent/decisions/mingle";
import { getCouncilVote, getPowerAction, getPowerLobbyMessage } from "./agent/decisions/power";
import {
  breakTwoNamesTie,
  getTwoNamesBallot,
  getTwoNamesInitialNames,
  getTwoNamesOverride,
  getTwoNamesPlea,
  getTwoNamesReplacement,
} from "./agent/decisions/two-names";
import { getCandidateSelection, getEmpowerRevote, getVotes } from "./agent/decisions/vote";
import type { AgentProviderClient, InfluenceAgentOptions } from "./agent/options";
import type { Personality } from "./agent/prompts/personalities";
import { AgentProvider } from "./agent/provider";
import { DecisionTurn } from "./agent/turn";
import type { LaunchFormatId } from "./formats";
import type {
  AgentCallOptions,
  AllianceActionOpportunity,
  AllianceHuddlePromptContext,
  CandidateChoiceRequest,
  DurableProviderTurnBinding,
  IAgent,
  PhaseContext,
  PlayerContinuityCapsule,
  PowerActionOptions,
  PowerLobbyExposure,
} from "./game-runner.types";
import { HOUSE_CAST } from "./house-personas";
import { DEFAULT_MODEL_ID } from "./model-catalog";
import type { CognitionTurnCandidate } from "./player-belief-ledger";
import type { RetrospectiveSpeakerContext } from "./retrospective-context";
import type { TokenTracker } from "./token-tracker";
import type { AgentGender, Phase, Player, UUID } from "./types";
import { randomUUID } from "node:crypto";
import type OpenAI from "openai";

export type { Personality } from "./agent/prompts/personalities";
export type { InfluenceAgentOptions } from "./agent/options";
export { AGENT_TOOL_SEMANTIC_ACTION_IDS } from "./agent/policy";

/** Public game-runner contract. See agent/README.md for the phase, prompt and provider boundaries. */
export class InfluenceAgent implements IAgent {
  readonly gender: AgentGender | null;
  private readonly seat: AgentSeat;
  private readonly provider: AgentProvider;

  constructor(
    readonly id: UUID,
    readonly name: string,
    readonly personality: Personality,
    provider: AgentProviderClient,
    readonly model: string = DEFAULT_MODEL_ID,
    backstory?: string,
    options: InfluenceAgentOptions = {},
  ) {
    this.gender = options.gender ?? null;
    this.seat = new AgentSeat(id, name, personality, backstory, options);
    this.provider = new AgentProvider(this.seat, provider, model, options);
  }

  private turn(ctx: PhaseContext) {
    return new DecisionTurn(this.seat, this.provider, ctx);
  }

  getLastPrivateDecisionId() {
    return this.provider.trace.getLastPrivateDecisionId();
  }

  setDurableProviderTurnBinding(binding: DurableProviderTurnBinding | null) {
    return this.provider.setDurableProviderTurnBinding(binding);
  }

  getBeliefLedger() {
    return this.seat.getBeliefLedger();
  }

  getSceneTacticalNotes() {
    return this.seat.getSceneTacticalNotes();
  }

  commitCognitionCandidate(
    candidate: CognitionTurnCandidate,
    context?: {
      round?: number;
      phase?: Phase;
      action?: string;
      roster?: ReadonlyArray<{ id: UUID; name: string }>;
    },
  ) {
    return this.seat.commitCognitionCandidate(candidate, context);
  }

  setTokenTracker(tracker: TokenTracker) {
    return this.provider.trace.setTokenTracker(tracker);
  }

  onGameStart(gameId: UUID, allPlayers: Array<Pick<Player, "id" | "name" | "gender">>) {
    return this.seat.onGameStart(gameId, allPlayers);
  }

  async onPhaseStart(_ctx: PhaseContext): Promise<void> {}
  getRecallContinuitySnapshot() {
    return this.seat.getRecallContinuitySnapshot();
  }

  getContinuityCapsule() {
    return this.seat.getContinuityCapsule();
  }

  getPassiveQueryState() {
    return this.seat.getPassiveQueryState();
  }

  setPassiveQueryState(
    queryText: string | null,
    embedding: readonly number[] | null,
    embeddedSequences?: readonly number[] | null,
  ) {
    return this.seat.setPassiveQueryState(queryText, embedding, embeddedSequences);
  }

  restoreContinuityCapsule(
    capsule: PlayerContinuityCapsule,
    _options: { livingPlayerNames?: readonly string[] } = {},
  ) {
    return this.seat.restoreContinuityCapsule(capsule, _options);
  }

  getRetrospectiveSpeaker() {
    return this.provider.getRetrospectiveSpeaker();
  }

  prepareRetrospectiveSetup(signal?: AbortSignal) {
    return this.provider.prepareRetrospectiveSetup(signal);
  }

  getRetrospectiveStatement(
    ctx: PhaseContext,
    retrospective: RetrospectiveSpeakerContext,
    options?: AgentCallOptions,
  ) {
    return this.provider.getRetrospectiveStatement(ctx, retrospective, options);
  }

  getIntroduction(ctx: PhaseContext) {
    return this.turn(ctx).run(getIntroduction);
  }

  getLobbyMessage(ctx: PhaseContext) {
    return this.turn(ctx).run(getLobbyMessage);
  }

  getWhispers(ctx: PhaseContext) {
    return this.turn(ctx).run(getWhispers);
  }

  getMingleIntent(ctx: PhaseContext) {
    return this.turn(ctx).run(getMingleIntent);
  }

  getAllianceAction(ctx: PhaseContext, opportunity: AllianceActionOpportunity) {
    return this.turn(ctx).run(getAllianceAction, opportunity);
  }

  getAllianceHuddleTurn(
    ctx: PhaseContext,
    huddle: AllianceHuddlePromptContext,
    _history?: Array<{ from: string; text: string }>,
  ) {
    return this.turn(ctx).run(getAllianceHuddleTurn, huddle);
  }

  sendRoomMessage(
    ctx: PhaseContext,
    roomMates: string[],
    conversationHistory?: Array<{ from: string; text: string }>,
  ) {
    return this.turn(ctx).run(sendRoomMessage, roomMates, conversationHistory);
  }

  takeMingleTurn(ctx: PhaseContext, _roomMates?: string[], _history?: Array<{ from: string; text: string }>) {
    return this.turn(ctx).run(takeMingleTurn);
  }

  getRumorMessage(ctx: PhaseContext) {
    return this.turn(ctx).run(getRumorMessage);
  }

  getVotes(ctx: PhaseContext) {
    return this.turn(ctx).run(getVotes);
  }

  getEmpowerRevote(ctx: PhaseContext, tiedCandidates: UUID[], originalVote: { empowerTarget: UUID }) {
    return this.turn(ctx).run(getEmpowerRevote, tiedCandidates, originalVote);
  }

  getCandidateSelection(ctx: PhaseContext, request: CandidateChoiceRequest) {
    return this.turn(ctx).run(getCandidateSelection, request);
  }

  getPowerLobbyMessage(ctx: PhaseContext, candidates: [UUID, UUID], exposePressure: PowerLobbyExposure[]) {
    return this.turn(ctx).run(getPowerLobbyMessage, candidates, exposePressure);
  }

  getPowerAction(ctx: PhaseContext, candidates: [UUID, UUID], options: PowerActionOptions = {}) {
    return this.turn(ctx).run(getPowerAction, candidates, options);
  }

  getCouncilVote(ctx: PhaseContext, candidates: [UUID, UUID]) {
    return this.turn(ctx).run(getCouncilVote, candidates);
  }

  pickRoundFormat(ctx: PhaseContext, offeredFormats: [LaunchFormatId, LaunchFormatId]) {
    return this.turn(ctx).run(pickRoundFormat, offeredFormats);
  }

  getSaveOrEliminateBallot(ctx: PhaseContext, aliveIds: UUID[]) {
    return this.turn(ctx).run(getSaveOrEliminateBallot, aliveIds);
  }

  getVoteBombBallot(ctx: PhaseContext, aliveIds: UUID[]) {
    return this.turn(ctx).run(getVoteBombBallot, aliveIds);
  }

  getMajorityEliminationBallot(ctx: PhaseContext, aliveIds: UUID[]) {
    return this.turn(ctx).run(getMajorityEliminationBallot, aliveIds);
  }

  getEvenVotesBallot(ctx: PhaseContext, aliveIds: UUID[]) {
    return this.turn(ctx).run(getEvenVotesBallot, aliveIds);
  }

  getRestrictedHistoryBallot(ctx: PhaseContext, legalTargetIds: UUID[]) {
    return this.turn(ctx).run(getRestrictedHistoryBallot, legalTargetIds);
  }

  getTwoNamesInitialNames(ctx: PhaseContext, legalNomineeIds: UUID[]) {
    return this.turn(ctx).run(getTwoNamesInitialNames, legalNomineeIds);
  }

  getTwoNamesOverride(ctx: PhaseContext, initialNomineeIds: [UUID, UUID]) {
    return this.turn(ctx).run(getTwoNamesOverride, initialNomineeIds);
  }

  getTwoNamesReplacement(ctx: PhaseContext, legalReplacementIds: UUID[]) {
    return this.turn(ctx).run(getTwoNamesReplacement, legalReplacementIds);
  }

  getTwoNamesBallot(ctx: PhaseContext, finalistIds: [UUID, UUID]) {
    return this.turn(ctx).run(getTwoNamesBallot, finalistIds);
  }

  breakTwoNamesTie(ctx: PhaseContext, finalistIds: [UUID, UUID]) {
    return this.turn(ctx).run(breakTwoNamesTie, finalistIds);
  }

  getTwoNamesPlea(ctx: PhaseContext, finalistIds: [UUID, UUID], options?: AgentCallOptions) {
    return this.turn(ctx).run(getTwoNamesPlea, finalistIds, options);
  }

  getBouncePointer(
    ctx: PhaseContext,
    board: { safe: UUID[]; vulnerable: UUID[]; unclassified: UUID[]; nextActorId: UUID | null },
  ) {
    return this.turn(ctx).run(getBouncePointer, board);
  }

  getSafetyBounceVote(ctx: PhaseContext, vulnerableIds: UUID[]) {
    return this.turn(ctx).run(getSafetyBounceVote, vulnerableIds);
  }

  breakFormatEliminationTie(ctx: PhaseContext, tiedSet: UUID[]) {
    return this.turn(ctx).run(breakFormatEliminationTie, tiedSet);
  }

  getEliminationMessage(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getEliminationMessage, options);
  }

  getDiaryEntry(ctx: PhaseContext, question: string, sessionHistory?: Array<{ question: string; answer: string }>) {
    return this.turn(ctx).run(getDiaryEntry, question, sessionHistory);
  }

  getPlea(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getPlea, options);
  }

  getEndgameEliminationVote(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getEndgameEliminationVote, options);
  }

  getAccusation(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getAccusation, options);
  }

  getDefense(ctx: PhaseContext, accusation: string, accuserName: string, options?: AgentCallOptions) {
    return this.turn(ctx).run(getDefense, accusation, accuserName, options);
  }

  getOpeningStatement(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getOpeningStatement, options);
  }

  getJuryQuestion(ctx: PhaseContext, finalistIds: [UUID, UUID], options?: AgentCallOptions) {
    return this.turn(ctx).run(getJuryQuestion, finalistIds, options);
  }

  getJuryAnswer(ctx: PhaseContext, question: string, jurorName: string, options?: AgentCallOptions) {
    return this.turn(ctx).run(getJuryAnswer, question, jurorName, options);
  }

  getClosingArgument(ctx: PhaseContext, options?: AgentCallOptions) {
    return this.turn(ctx).run(getClosingArgument, options);
  }

  getJuryVote(ctx: PhaseContext, finalistIds: [UUID, UUID], options?: AgentCallOptions) {
    return this.turn(ctx).run(getJuryVote, finalistIds, options);
  }
}

export function createAgentCast(
  openaiClient: OpenAI,
  model = DEFAULT_MODEL_ID,
  options: InfluenceAgentOptions = {},
): InfluenceAgent[] {
  return HOUSE_CAST.map(({ name, personality, gender }) => {
    const id: UUID = randomUUID();
    return new InfluenceAgent(id, name, personality, openaiClient, model, undefined, { ...options, gender });
  });
}
