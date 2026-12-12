import sharp from "sharp";
import type { ModelInvocationMessage } from "@influence/engine";
import { assertGrid, cellKey, insideGrid } from "@influence/engine/competitions/components";
import { readPayload, storeImage, type StoredPayload } from "../payload-storage";
import type { PackageBoard } from "@influence/engine/competitions/package-contract";

const TILE = 48;
const MARGIN = 36;
const COLORS = ["#e8ab62", "#9fc7f5", "#d0b0f3", "#93dbb8"];

function columnLabel(column: number): string {
  const group = Math.floor(column / 26);
  const prefix = group === 0 ? "" : String.fromCharCode(64 + group);
  return prefix + String.fromCharCode(65 + column % 26);
}

function inlineBoardPng(png: Buffer): NonNullable<ModelInvocationMessage["images"]>[number] {
  return { url: "data:image/png;base64," + png.toString("base64"), detail: "low" };
}

export async function freezePackageBoardImage(board: PackageBoard, roster: readonly string[]) {
  assertGrid(board);
  const cells = new Map<string, PackageBoard["cells"][number]>();
  for (const cell of board.cells) {
    if (!insideGrid(board, cell) || cells.has(cellKey(cell)) || (cell.ownerId && !roster.includes(cell.ownerId))) throw new Error("Invalid board preview cell");
    cells.set(cellKey(cell), cell);
  }
  const width = MARGIN * 2 + board.width * TILE, height = MARGIN * 2 + board.height * TILE;
  const markup: string[] = [];
  for (let column = 0; column < board.width; column++) markup.push(`<text x="${MARGIN + (column + .5) * TILE}" y="24">${columnLabel(column)}</text>`);
  for (let row = 0; row < board.height; row++) {
    markup.push(`<text x="20" y="${MARGIN + row * TILE + 30}">${row + 1}</text>`);
    for (let column = 0; column < board.width; column++) {
      const cell = cells.get(cellKey({ column, row }));
      const owner = cell?.ownerId ? roster.indexOf(cell.ownerId) + 1 : 0;
      const x = MARGIN + column * TILE, y = MARGIN + row * TILE;
      markup.push(`<rect x="${x}" y="${y}" width="${TILE}" height="${TILE}" fill="${owner ? COLORS[(owner - 1) % COLORS.length] : "#34465c"}" stroke="${cell?.highlight ? "#ffd166" : "#132134"}" stroke-width="${cell?.highlight ? 3 : 1}"/>`);
      const label = cell?.label ?? (owner ? String(owner) : "");
      if (label) {
        const visible = Array.from(label).slice(0, 8).join("").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        markup.push(`<text x="${x + TILE / 2}" y="${y + 30}" font-size="${label.length > 2 ? 10 : 18}" fill="${owner ? "#101829" : "#f4f7ff"}">${visible}</text>`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#111d2e"/><g fill="#f4f7ff" text-anchor="middle" font-family="sans-serif" font-size="18" font-weight="bold">${markup.join("")}</g></svg>`;
  return storeImage(await sharp(Buffer.from(svg)).png().toBuffer(), "image/png");
}

export async function readPackageBoardImage(ref: StoredPayload<Buffer>): Promise<NonNullable<ModelInvocationMessage["images"]>[number]> {
  if (ref.codec !== "binary") throw new Error("Frozen package board must reference binary PNG bytes");
  return inlineBoardPng(await readPayload(ref));
}
