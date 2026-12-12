import { canonicalDigest } from "../schemas";
import { ComponentError } from "./geometry";
import type { Cell, Rotation } from "./geometry";

export interface ShapeDefinition { id: string; label: string; cells: Cell[]; quantity: 1 }
export interface PiecePlacement { anchor: Cell; rotation: Rotation; reflected: boolean; cells: Cell[] }
export interface PolyominoPiece { id: string; playerId: string; shapeId: string; status: "available" | "placed" | "retired"; consumedRound: number | null; placement: PiecePlacement | null }

export function createPieceInventory(roster: readonly string[], shapes: readonly ShapeDefinition[]): PolyominoPiece[] {
  return roster.flatMap(playerId => shapes.map(shape => ({
    id: canonicalDigest({ playerId, shapeId: shape.id, instance: 0 }), playerId, shapeId: shape.id,
    status: "available", consumedRound: null, placement: null,
  })));
}
export function ownedAvailablePiece(pieces: readonly PolyominoPiece[], playerId: string, pieceId: string): PolyominoPiece {
  const piece = pieces.find(item => item.id === pieceId && item.playerId === playerId);
  if (!piece) throw new ComponentError("foreign_piece", "Choose one of your own piece IDs");
  if (piece.status !== "available") throw new ComponentError("used_piece", "This piece has already been placed or retired");
  return piece;
}
export function consumePiece(pieces: readonly PolyominoPiece[], playerId: string, pieceId: string, round: number, placement: PiecePlacement | null): PolyominoPiece[] {
  ownedAvailablePiece(pieces, playerId, pieceId);
  if (!Number.isSafeInteger(round) || round < 1) throw new ComponentError("invalid_round", "A consumed piece needs its accepted positive round");
  return pieces.map(piece => piece.id === pieceId
    ? { ...piece, status: placement ? "placed" : "retired", consumedRound: round, placement: structuredClone(placement) }
    : structuredClone(piece));
}
