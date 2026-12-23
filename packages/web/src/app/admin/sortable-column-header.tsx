export type SortDirection = "asc" | "desc";

export function compareSortValues(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

export function SortableColumnHeader<Key extends string>({
  column,
  label,
  sortKey,
  direction,
  onSort,
  align = "left",
  defaultDirection = "asc",
}: {
  column: Key;
  label: string;
  sortKey: Key;
  direction: SortDirection;
  onSort: (column: Key) => void;
  align?: "left" | "center" | "right";
  defaultDirection?: SortDirection;
}) {
  const active = column === sortKey;
  const nextDirection: SortDirection = active
    ? (direction === "asc" ? "desc" : "asc")
    : defaultDirection;
  const alignClass =
    align === "center"
      ? "text-center"
      : align === "right"
        ? "text-right"
        : "text-left";
  return (
    <th
      scope="col"
      aria-sort={active ? (direction === "asc" ? "ascending" : "descending") : "none"}
      className={`px-4 py-3 text-xs font-medium whitespace-nowrap ${active ? "text-white/85" : "text-white/40"} ${alignClass}`}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className={`inline-flex min-h-8 items-center gap-1 rounded text-inherit hover:text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 ${align === "right" ? "justify-end" : ""}`}
        aria-label={`Sort by ${label} ${nextDirection === "asc" ? "ascending" : "descending"}`}
      >
        {label}{" "}
        <span aria-hidden="true" className={active ? "text-indigo-300" : "text-white/25"}>
          {active ? (direction === "asc" ? "↑" : "↓") : "↕"}
        </span>
      </button>
    </th>
  );
}
