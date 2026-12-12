/** Keep the raw text. Number inputs turn a partly entered amount into an empty string. */
export function optionalBudgetUsd(raw: string, kind: "model" | "build"): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const amount = Number(text);
  if (/[^0-9.]/.test(text) || amount <= 0 || !Number.isFinite(amount)) {
    throw new Error(`Enter a positive ${kind} budget in USD, or leave it blank.`);
  }
  return amount;
}

export function OptionalBudget({ label, value, onChange }: {
  label: string; value: string; onChange: (value: string) => void;
}) {
  return <label className="block text-sm text-white/75">
    {label} <span className="text-white/60">(optional)</span>
    <input className="mt-2 w-full rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm text-white focus:outline-cyan-300"
      aria-label={label} inputMode="decimal" placeholder="No spending limit" value={value}
      onInput={event => onChange(event.currentTarget.value)} />
  </label>;
}
