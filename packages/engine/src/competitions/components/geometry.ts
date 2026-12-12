/** Trusted bounded geometry. Candidate modules are never imported here. */
export interface Cell { column: number; row: number }
export interface Grid { width: number; height: number }
export type Rotation = 0 | 90 | 180 | 270;
export class ComponentError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = "ComponentError"; }
}
export const cellKey = (cell: Cell): string => cell.column + "," + cell.row;
export function canonicalCells(cells: readonly Cell[]): Cell[] {
  return cells.map(cell => ({ column: cell.column, row: cell.row })).sort((a, b) => a.row - b.row || a.column - b.column);
}
export function neighbors(cell: Cell): Cell[] {
  return [{ column: cell.column - 1, row: cell.row }, { column: cell.column + 1, row: cell.row },
    { column: cell.column, row: cell.row - 1 }, { column: cell.column, row: cell.row + 1 }];
}
export function insideGrid(grid: Grid, cell: Cell): boolean {
  return Number.isSafeInteger(cell.column) && Number.isSafeInteger(cell.row)
    && cell.column >= 0 && cell.row >= 0 && cell.column < grid.width && cell.row < grid.height;
}
export function assertGrid(grid: Grid): void {
  if (!Number.isSafeInteger(grid.width) || !Number.isSafeInteger(grid.height)
    || grid.width < 1 || grid.height < 1 || grid.width > 32 || grid.height > 32) {
    throw new ComponentError("invalid_grid", "Grid dimensions must be integers from 1 through 32");
  }
}
export function connectedDistricts(cells: readonly Cell[]): Cell[][] {
  const remaining = new Map(cells.map(cell => [cellKey(cell), cell]));
  const groups: Cell[][] = [];
  while (remaining.size) {
    const first = remaining.values().next().value as Cell;
    remaining.delete(cellKey(first));
    const pending = [first], group: Cell[] = [];
    while (pending.length) {
      const cell = pending.pop()!;
      group.push(cell);
      for (const neighbor of neighbors(cell)) if (remaining.delete(cellKey(neighbor))) pending.push(neighbor);
    }
    groups.push(canonicalCells(group));
  }
  return groups;
}
export function assertShape(cells: readonly Cell[], maximumCells = 64): void {
  if (!cells.length || cells.length > maximumCells
    || cells.some(cell => !Number.isSafeInteger(cell.column) || !Number.isSafeInteger(cell.row)
      || cell.column < 0 || cell.row < 0 || cell.column >= 32 || cell.row >= 32)
    || new Set(cells.map(cellKey)).size !== cells.length
    || Math.min(...cells.map(cell => cell.column)) !== 0 || Math.min(...cells.map(cell => cell.row)) !== 0
    || connectedDistricts(cells).length !== 1) {
    throw new ComponentError("invalid_shape", "Shape must be normalized, connected, nonempty and contain distinct bounded integer cells");
  }
}
export function transformShape(cells: readonly Cell[], rotation: Rotation, reflected: boolean): Cell[] {
  assertShape(cells);
  if (![0, 90, 180, 270].includes(rotation) || typeof reflected !== "boolean") {
    throw new ComponentError("invalid_orientation", "Use a supported quarter-turn and a boolean reflection");
  }
  let transformed = cells.map(cell => ({ column: reflected ? -cell.column : cell.column, row: cell.row }));
  for (let count = 0; count < rotation / 90; count++) transformed = transformed.map(cell => ({ column: -cell.row, row: cell.column }));
  const minColumn = Math.min(...transformed.map(cell => cell.column)), minRow = Math.min(...transformed.map(cell => cell.row));
  return canonicalCells(transformed.map(cell => ({ column: cell.column - minColumn, row: cell.row - minRow })));
}
export function placementCells(cells: readonly Cell[], rotation: Rotation, reflected: boolean, anchor: Cell): Cell[] {
  if (!Number.isSafeInteger(anchor.column) || !Number.isSafeInteger(anchor.row)) throw new ComponentError("invalid_anchor", "Anchor must use integer coordinates");
  return transformShape(cells, rotation, reflected).map(cell => ({ column: cell.column + anchor.column, row: cell.row + anchor.row }));
}
export function assertPlacement(grid: Grid, occupied: readonly Cell[], footprint: readonly Cell[]): void {
  assertGrid(grid);
  const outside = footprint.filter(cell => !insideGrid(grid, cell));
  if (outside.length) throw new ComponentError("out_of_bounds", "Placement leaves the board at " + outside.map(cellKey).join("; "));
  const taken = new Set(occupied.map(cellKey));
  const overlap = footprint.filter(cell => taken.has(cellKey(cell)));
  if (overlap.length) throw new ComponentError("overlap", "Placement overlaps occupied cells " + overlap.map(cellKey).join("; "));
}
export interface GeometricPlacement { rotation: Rotation; reflected: boolean; anchor: Cell; cells: Cell[] }
export function enumeratePlacements(grid: Grid, shape: readonly Cell[], occupied: readonly Cell[], rotations: readonly Rotation[] = [0, 90, 180, 270], reflections = true): GeometricPlacement[] {
  assertGrid(grid); assertShape(shape);
  const taken = new Set(occupied.map(cellKey)), seen = new Set<string>(), result: GeometricPlacement[] = [];
  for (const reflected of reflections ? [false, true] : [false]) for (const rotation of rotations) {
    const transformed = transformShape(shape, rotation, reflected);
    for (let row = 0; row < grid.height; row++) for (let column = 0; column < grid.width; column++) {
      const anchor = { column, row }, cells = transformed.map(cell => ({ column: cell.column + column, row: cell.row + row }));
      if (cells.some(cell => !insideGrid(grid, cell) || taken.has(cellKey(cell)))) continue;
      const key = cells.map(cellKey).join(";");
      if (!seen.has(key)) { seen.add(key); result.push({ rotation, reflected, anchor, cells }); }
    }
  }
  return result;
}
