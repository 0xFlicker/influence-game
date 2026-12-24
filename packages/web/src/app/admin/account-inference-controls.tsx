"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import {
  AdminStatusPill,
  RelativeTime,
  opsButtonClass,
  opsControlClass,
  opsPanelClass,
} from "./admin-ops-primitives";

type Policy = {
  text: number;
  image: number;
  renewal: "none" | "monthly";
  textBurst: number;
  imageDaily: number;
  textConcurrency: number;
  imageConcurrency: number;
};
type Plan = { id: string; name: string; version: number; policy: Policy };
type HistoryEntry = {
  id?: string;
  actorId?: string | null;
  reason?: string;
  command?: Record<string, unknown>;
  createdAt?: string;
};
type Details = {
  account: {
    planId: string;
    textBalance: number;
    imageBalance: number;
    textGrant: number;
    imageGrant: number;
    paused: boolean;
    overrides: Partial<Policy>;
  };
  policy: Policy;
  imageExempt: boolean;
  history: HistoryEntry[];
  pending: { id: string; state: string; category: string }[];
};

export function AccountInferenceControls({ userId }: { userId: string }) {
  const [data, setData] = useState<Details | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [sysop, setSysop] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const pending = useRef<{ key: string; id: string } | null>(null);

  const refresh = useCallback(async () => {
    const [details, catalog] = await Promise.all([
      apiFetch<Details>(`/api/admin/inference/accounts/${encodeURIComponent(userId)}`),
      apiFetch<{ plans: Plan[]; sysop: boolean }>("/api/admin/inference/plans"),
    ]);
    setData(details);
    setPlans(catalog.plans);
    setSysop(catalog.sysop);
  }, [userId]);

  useEffect(() => {
    let active = true;
    Promise.all([
      apiFetch<Details>(`/api/admin/inference/accounts/${encodeURIComponent(userId)}`),
      apiFetch<{ plans: Plan[]; sysop: boolean }>("/api/admin/inference/plans"),
    ])
      .then(([d, p]) => {
        if (active) {
          setData(d);
          setPlans(p.plans);
          setSysop(p.sysop);
        }
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : "Failed to load account controls.");
      });
    return () => {
      active = false;
    };
  }, [userId]);

  async function command(body: Record<string, unknown>) {
    if (!reason.trim()) {
      setError("Enter a reason for this adjustment.");
      return;
    }
    const payload = { ...body, userId, reason };
    const key = JSON.stringify(payload);
    if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      await apiFetch("/api/admin/inference/actions", {
        method: "POST",
        body: JSON.stringify({ ...payload, actionId: pending.current.id }),
      });
      pending.current = null;
      await refresh();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Adjustment failed. Retry uses the same action ID.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`${opsPanelClass} space-y-5 p-5`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Account controls</h2>
          {data && (
            <p className="mt-1 text-sm text-white/70 tabular-nums">
              Available text: {data.account.textBalance} + {data.account.textGrant} granted · Images:{" "}
              {data.account.imageBalance} + {data.account.imageGrant} granted · Image exemption:{" "}
              {data.imageExempt ? "Yes" : "No"}
            </p>
          )}
        </div>
        {data && (
          <AdminStatusPill tone={data.account.paused ? "rose" : "emerald"}>
            {data.account.paused ? "Generation paused" : "Generation enabled"}
          </AdminStatusPill>
        )}
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-rose-400/35 bg-rose-950/25 px-3.5 py-2.5 text-sm text-rose-200"
        >
          {error}
        </p>
      )}

      {data && (
        <>
          <label className="block space-y-1.5 text-sm font-medium text-white/80">
            <span>Adjustment reason</span>
            <input
              className={`${opsControlClass} w-full`}
              placeholder="Required audit reason for any allowance, plan, or pause change…"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={2000}
            />
          </label>

          <fieldset disabled={busy} className="space-y-4">
            <div className="grid gap-4 lg:grid-cols-2">
              <form
                className="flex flex-wrap items-center gap-2.5 rounded-lg border border-white/10 bg-black/20 p-3.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void command({
                    kind: "grant",
                    category: f.get("category"),
                    amount: Number(f.get("amount")),
                  });
                }}
              >
                <select className={opsControlClass} name="category" aria-label="Grant category">
                  <option value="text">Text</option>
                  <option value="image">Images</option>
                </select>
                <input
                  className={`${opsControlClass} w-28 tabular-nums`}
                  name="amount"
                  aria-label="Grant amount"
                  type="number"
                  min={1}
                  max={1000000}
                  defaultValue={25}
                />
                <button type="submit" className="influence-button-primary min-h-10 rounded-lg px-4 text-sm">
                  Add allowance
                </button>
              </form>

              <form
                className="flex flex-wrap items-center gap-2.5 rounded-lg border border-white/10 bg-black/20 p-3.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void command({ kind: "assign", planId: new FormData(e.currentTarget).get("plan") });
                }}
              >
                <select
                  className={`${opsControlClass} flex-1`}
                  name="plan"
                  aria-label="Account plan"
                  defaultValue={data.account.planId}
                >
                  {plans.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button type="submit" className={opsButtonClass}>
                  Assign plan and refresh allowance
                </button>
              </form>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={
                  data.account.paused
                    ? "influence-button-primary min-h-10 rounded-lg px-4 text-sm"
                    : "influence-button-danger min-h-10 rounded-lg px-4 text-sm"
                }
                onClick={() => void command({ kind: "pause", paused: !data.account.paused })}
              >
                {data.account.paused ? "Resume generation" : "Pause generation"}
              </button>

              {sysop && (
                <>
                  <button
                    type="button"
                    className={opsButtonClass}
                    onClick={() => void command({ kind: "exemption", exempt: !data.imageExempt })}
                  >
                    Toggle image exemption
                  </button>
                  <button
                    type="button"
                    className={opsButtonClass}
                    onClick={() => void command({ kind: "exemption", exempt: null })}
                  >
                    Use role default exemption
                  </button>
                </>
              )}
            </div>

            <div className="space-y-2.5">
              <details className="rounded-lg border border-white/10 bg-black/20 p-3.5">
                <summary className="cursor-pointer text-sm font-medium text-white/85">
                  Account overrides
                </summary>
                <PolicyForm
                  key={JSON.stringify(data.policy)}
                  policy={data.policy}
                  onSave={(overrides) => void command({ kind: "overrides", overrides })}
                />
                <button
                  type="button"
                  className={opsButtonClass}
                  onClick={() => void command({ kind: "overrides", overrides: {} })}
                >
                  Clear all overrides
                </button>
              </details>

              <details className="rounded-lg border border-white/10 bg-black/20 p-3.5">
                <summary className="cursor-pointer text-sm font-medium text-white/85">
                  Edit plan policies (all assigned accounts)
                </summary>
                {plans.map((plan) => (
                  <section key={`${plan.id}:${plan.version}`} className="my-4 border-t border-white/10 pt-3">
                    <h3 className="text-sm font-semibold text-white">{plan.name}</h3>
                    <PolicyForm
                      policy={plan.policy}
                      onSave={(policy) =>
                        void command({
                          kind: "plan_policy",
                          planId: plan.id,
                          version: plan.version,
                          policy,
                        })
                      }
                    />
                  </section>
                ))}
              </details>

              <details className="rounded-lg border border-white/10 bg-black/20 p-3.5">
                <summary className="cursor-pointer text-sm font-medium text-white/85">
                  Pending generations ({data.pending.length})
                </summary>
                <p className="mt-2 text-xs text-white/55">
                  Reconcile only after confirming the provider outcome. Failure refunds the reservation; success consumes it.
                </p>
                {data.pending.map((r) => (
                  <div
                    key={r.id}
                    className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 bg-white/[0.02] p-3 text-xs"
                  >
                    <div className="min-w-0 break-all">
                      <code className="font-mono text-white/80">{r.id}</code>
                      <span className="ml-2 text-white/55">
                        {r.category} · {r.state}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={opsButtonClass}
                        onClick={() =>
                          void command({ kind: "reconcile", reservationId: r.id, outcome: "failed" })
                        }
                      >
                        Confirm failed / refund
                      </button>
                      <button
                        type="button"
                        className={opsButtonClass}
                        onClick={() =>
                          void command({ kind: "reconcile", reservationId: r.id, outcome: "succeeded" })
                        }
                      >
                        Confirm success
                      </button>
                    </div>
                  </div>
                ))}
              </details>
            </div>
          </fieldset>

          <details className="rounded-lg border border-white/10 bg-black/20 p-3.5">
            <summary className="cursor-pointer text-sm font-medium text-white/85">
              Adjustment history ({data.history.length})
            </summary>
            {data.history.length === 0 ? (
              <p className="mt-2 text-xs text-white/50">No adjustments recorded for this account.</p>
            ) : (
              <div className="mt-3 overflow-x-auto rounded-lg border border-white/10">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-white/10 bg-white/[0.02] text-white/45">
                    <tr>
                      <th className="px-3 py-2 font-medium">Action</th>
                      <th className="px-3 py-2 font-medium">Reason</th>
                      <th className="px-3 py-2 font-medium">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {data.history.map((entry, index) => (
                      <tr key={entry.id ?? index}>
                        <td className="px-3 py-2 font-mono text-white/80">
                          {String(entry.command?.kind ?? "adjustment")}
                        </td>
                        <td className="px-3 py-2 text-white/65">{entry.reason ?? "—"}</td>
                        <td className="px-3 py-2">
                          <RelativeTime value={entry.createdAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </details>
        </>
      )}
    </section>
  );
}

function PolicyForm({ policy, onSave }: { policy: Policy; onSave: (p: Policy) => void }) {
  return (
    <form
      className="my-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const p = { ...policy };
        for (const key of [
          "text",
          "image",
          "textBurst",
          "imageDaily",
          "textConcurrency",
          "imageConcurrency",
        ] as const) {
          p[key] = Number(f.get(key));
        }
        p.renewal = f.get("renewal") as Policy["renewal"];
        onSave(p);
      }}
    >
      {(
        ["text", "image", "textBurst", "imageDaily", "textConcurrency", "imageConcurrency"] as const
      ).map((k) => (
        <label key={k} className="space-y-1 text-xs text-white/65">
          <span>{k}</span>
          <input
            className={`${opsControlClass} block w-full tabular-nums`}
            name={k}
            type="number"
            min={0}
            max={1000000}
            defaultValue={policy[k]}
          />
        </label>
      ))}
      <label className="space-y-1 text-xs text-white/65">
        <span>Renewal</span>
        <select className={`${opsControlClass} block w-full`} name="renewal" defaultValue={policy.renewal}>
          <option value="none">None</option>
          <option value="monthly">Monthly</option>
        </select>
      </label>
      <div className="flex items-end">
        <button type="submit" className={opsButtonClass}>
          Save policy
        </button>
      </div>
    </form>
  );
}
