import { useCallback, useEffect, useState } from "react";
import { Boxes, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { canDo } from "../../lib/auth";
import { useNet } from "../../lib/store";

type ReliefItem = {
  id: string;
  name: string;
  category: string;
  unit: string;
  total: number;
  reserved: number;
  available: number;
  expiringSoon: number;
};
type ReliefRequest = {
  id: string;
  category: string;
  quantity: number;
  urgency: string;
  status: string;
  deliveryLat: number;
  deliveryLng: number;
  deliveryNote: string;
};
type Dashboard = {
  shortages: Array<{ category: string; requested: number }>;
  pendingByStatus: Array<{ status: string; count: number }>;
  shelterUtilization: { occupancy: number; capacity: number };
};

/** Beacon Relief — inventory ledger, requests, allocation, dashboards. */
export default function Relief() {
  const liveTick = useNet((s) => s.liveTick);
  const [items, setItems] = useState<ReliefItem[]>([]);
  const [requests, setRequests] = useState<ReliefRequest[]>([]);
  const [dash, setDash] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [recs, setRecs] = useState<{
    requestId: string;
    options: Array<{
      itemId: string;
      name: string;
      available: number;
      covers: boolean;
      portion: number;
    }>;
    note: string;
  } | null>(null);
  const [itemForm, setItemForm] = useState({ name: "", category: "food", unit: "units" });
  const [txForm, setTxForm] = useState({
    itemId: "",
    kind: "stock_in",
    quantity: "10",
    counterparty: "",
  });
  const [reqForm, setReqForm] = useState({
    category: "water",
    quantity: "100",
    urgency: "p1",
    deliveryLat: "31.2537",
    deliveryLng: "75.7033",
    deliveryNote: "",
  });

  const refresh = useCallback(async () => {
    try {
      setItems((await api.reliefItems()) as ReliefItem[]);
      setRequests((await api.reliefRequests()) as ReliefRequest[]);
      setDash(await api.reliefDashboard());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed to load relief data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 15000);
    return () => clearInterval(t);
  }, [refresh, liveTick]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await fn();
      await refresh();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "operation failed");
    } finally {
      setBusy(null);
    }
  };

  const canManage = canDo("relief.manage");

  return (
    <div className="mx-auto max-w-[960px] p-6">
      <div className="flex items-center gap-2.5">
        <Boxes size={19} className="text-dred" />
        <h1 className="text-[17px] font-semibold tracking-tight text-dink">Beacon Relief</h1>
      </div>

      {error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-dred/30 bg-dredbg px-3 py-2.5 text-[12.5px] text-dred"
        >
          {error}
        </div>
      )}

      {dash && (
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="rounded-xl border border-dline bg-dpanel p-3">
            <div className="text-[11px] uppercase tracking-wide text-dink3">
              Shelter utilization
            </div>
            <div className="mt-1 text-[15px] font-semibold text-dink">
              {dash.shelterUtilization.occupancy}/{dash.shelterUtilization.capacity}
            </div>
          </div>
          <div className="rounded-xl border border-dline bg-dpanel p-3">
            <div className="text-[11px] uppercase tracking-wide text-dink3">Pending requests</div>
            <div className="mt-1 text-[15px] font-semibold text-dink">
              {dash.pendingByStatus.reduce((n, s) => n + s.count, 0)}
            </div>
          </div>
          <div className="rounded-xl border border-dline bg-dpanel p-3">
            <div className="text-[11px] uppercase tracking-wide text-dink3">Shortages</div>
            <div className="mt-1 text-[15px] font-semibold text-dink">{dash.shortages.length}</div>
          </div>
        </div>
      )}

      {loading ? (
        <div className="mt-6 flex items-center gap-2 text-[13px] text-dink2">
          <Loader2 size={15} className="animate-spin" /> Loading…
        </div>
      ) : (
        <>
          <section className="mt-5">
            <h2 className="text-[14px] font-semibold text-dink">Inventory</h2>
            <div className="mt-2 space-y-2">
              {items.length === 0 && (
                <p className="text-[12.5px] text-dink2">No items tracked yet.</p>
              )}
              {items.map((i) => (
                <div key={i.id} className="rounded-xl border border-dline bg-dpanel p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-dink">{i.name}</span>
                    <span className="rounded border border-dline bg-dpanel2 px-1.5 py-0.5 text-[10.5px] text-dink2">
                      {i.category}
                    </span>
                    <span className="ml-auto text-[12.5px] font-semibold text-dink">
                      {i.available} {i.unit} available
                    </span>
                    {i.reserved > 0 && (
                      <span className="text-[11px] text-damber">{i.reserved} reserved</span>
                    )}
                    {i.expiringSoon > 0 && (
                      <span className="text-[11px] text-dred">{i.expiringSoon} expiring</span>
                    )}
                  </div>
                  {canManage && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {(["stock_in", "consume", "reserve", "damage"] as const).map((k) => (
                        <button
                          key={k}
                          className="rounded-lg border border-dline bg-dpanel2 px-2.5 py-1 text-[11.5px] font-medium text-dink disabled:opacity-50"
                          disabled={busy === i.id}
                          onClick={() =>
                            void run(i.id, () =>
                              api.reliefTx({
                                itemId: i.id,
                                kind: k,
                                quantity: Number(txForm.quantity) || 1,
                                counterparty: txForm.counterparty,
                              }),
                            )
                          }
                        >
                          {k.replace(/_/g, " ")} +{Number(txForm.quantity) || 1}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
            {canManage && (
              <div className="mt-2.5 grid grid-cols-1 gap-2 rounded-xl border border-dline bg-dpanel p-3 sm:grid-cols-2">
                <input
                  className="cmd-input"
                  placeholder="New item name"
                  value={itemForm.name}
                  onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })}
                />
                <select
                  className="cmd-input"
                  value={itemForm.category}
                  onChange={(e) => setItemForm({ ...itemForm, category: e.target.value })}
                  aria-label="Category"
                >
                  {["food", "water", "medicine", "clothing", "blankets", "hygiene", "other"].map(
                    (c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ),
                  )}
                </select>
                <button
                  className="col-span-2 rounded-lg bg-dred py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-50"
                  disabled={!itemForm.name.trim() || busy === "item"}
                  onClick={() =>
                    void run("item", () =>
                      api.createReliefItem({
                        name: itemForm.name.trim(),
                        category: itemForm.category,
                        unit: itemForm.unit,
                      }),
                    )
                  }
                >
                  Add item
                </button>
                <input
                  className="cmd-input"
                  placeholder="Tx quantity"
                  value={txForm.quantity}
                  onChange={(e) => setTxForm({ ...txForm, quantity: e.target.value })}
                />
                <input
                  className="cmd-input"
                  placeholder="Counterparty (transfers)"
                  value={txForm.counterparty}
                  onChange={(e) => setTxForm({ ...txForm, counterparty: e.target.value })}
                />
              </div>
            )}
          </section>

          <section className="mt-6">
            <h2 className="text-[14px] font-semibold text-dink">Relief requests</h2>
            <div className="mt-2 space-y-2">
              {requests.length === 0 && (
                <p className="text-[12.5px] text-dink2">No open requests.</p>
              )}
              {requests.map((r) => (
                <div key={r.id} className="rounded-xl border border-dline bg-dpanel p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-semibold text-dink">
                      {r.quantity} × {r.category}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-bold uppercase ${r.urgency === "p0" ? "bg-dred text-white" : "border border-dline text-dink2"}`}
                    >
                      {r.urgency}
                    </span>
                    <span className="rounded border border-dblue/40 bg-dbluebg px-1.5 py-0.5 text-[10.5px] font-semibold text-dblue">
                      {r.status}
                    </span>
                    <span className="ml-auto text-[11px] text-dink3">
                      deliver {r.deliveryLat.toFixed(4)}, {r.deliveryLng.toFixed(4)}
                    </span>
                  </div>
                  {r.deliveryNote && (
                    <p className="mt-1 text-[12px] text-dink2">{r.deliveryNote}</p>
                  )}
                  {canManage && r.status === "open" && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink disabled:opacity-50"
                        disabled={busy === r.id}
                        onClick={() =>
                          void run(r.id, async () =>
                            setRecs({ requestId: r.id, ...(await api.recommendAllocation(r.id)) }),
                          )
                        }
                      >
                        Recommend allocation
                      </button>
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dred disabled:opacity-50"
                        disabled={busy === r.id}
                        onClick={() =>
                          void run(r.id, () => api.reliefRequestStatus(r.id, "cancelled"))
                        }
                      >
                        Cancel request
                      </button>
                    </div>
                  )}
                  {recs?.requestId === r.id && (
                    <div className="mt-2 rounded-lg border border-dline bg-dpanel2 p-3">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-dink3">
                        {recs.note}
                      </div>
                      {recs.options.map((o) => (
                        <button
                          key={o.itemId}
                          className="mt-2 flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-dline px-3 py-2 text-left text-[12.5px] text-dink hover:border-dline2"
                          disabled={busy === r.id}
                          onClick={() =>
                            void run(r.id, async () => {
                              await api.allocateRelief(r.id, o.itemId);
                              setRecs(null);
                            })
                          }
                        >
                          <span className="font-semibold">{o.name}</span>
                          <span className="text-dink3">{o.available} available</span>
                          <span
                            className={`ml-auto font-semibold ${o.covers ? "text-dgreen" : "text-damber"}`}
                          >
                            {o.covers ? "covers fully" : `partial ${o.portion}`}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  {canManage && ["allocated", "preparing"].includes(r.status) && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {r.status === "allocated" && (
                        <button
                          className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink"
                          disabled={busy === r.id}
                          onClick={() =>
                            void run(r.id, () => api.reliefRequestStatus(r.id, "preparing"))
                          }
                        >
                          Prepare
                        </button>
                      )}
                      {r.status === "preparing" && (
                        <button
                          className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dink"
                          disabled={busy === r.id}
                          onClick={() =>
                            void run(r.id, () => api.reliefRequestStatus(r.id, "dispatched"))
                          }
                        >
                          Dispatch
                        </button>
                      )}
                      {r.status === "dispatched" && (
                        <button
                          className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dgreen"
                          disabled={busy === r.id}
                          onClick={() =>
                            void run(r.id, () =>
                              api.reliefRequestStatus(r.id, "delivered", "delivery confirmed"),
                            )
                          }
                        >
                          Confirm delivery
                        </button>
                      )}
                      <button
                        className="rounded-lg border border-dline bg-dpanel2 px-3 py-1.5 text-[12px] font-medium text-dred"
                        disabled={busy === r.id}
                        onClick={() =>
                          void run(r.id, () => api.reliefRequestStatus(r.id, "cancelled"))
                        }
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            {canManage && (
              <form
                className="mt-2.5 grid grid-cols-1 gap-2 rounded-xl border border-dline bg-dpanel p-3 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run("req", () =>
                    api.createReliefRequest({
                      category: reqForm.category,
                      quantity: Number(reqForm.quantity) || 1,
                      urgency: reqForm.urgency,
                      deliveryLat: Number(reqForm.deliveryLat),
                      deliveryLng: Number(reqForm.deliveryLng),
                      deliveryNote: reqForm.deliveryNote,
                    }),
                  );
                }}
              >
                <select
                  className="cmd-input"
                  value={reqForm.category}
                  onChange={(e) => setReqForm({ ...reqForm, category: e.target.value })}
                  aria-label="Category"
                >
                  {["food", "water", "medicine", "clothing", "blankets", "hygiene", "other"].map(
                    (c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ),
                  )}
                </select>
                <select
                  className="cmd-input"
                  value={reqForm.urgency}
                  onChange={(e) => setReqForm({ ...reqForm, urgency: e.target.value })}
                  aria-label="Urgency"
                >
                  {["p0", "p1", "p2"].map((p) => (
                    <option key={p} value={p}>
                      {p.toUpperCase()}
                    </option>
                  ))}
                </select>
                <input
                  className="cmd-input"
                  placeholder="Quantity"
                  value={reqForm.quantity}
                  onChange={(e) => setReqForm({ ...reqForm, quantity: e.target.value })}
                />
                <input
                  className="cmd-input"
                  placeholder="Delivery lat"
                  value={reqForm.deliveryLat}
                  onChange={(e) => setReqForm({ ...reqForm, deliveryLat: e.target.value })}
                />
                <input
                  className="cmd-input"
                  placeholder="Delivery lng"
                  value={reqForm.deliveryLng}
                  onChange={(e) => setReqForm({ ...reqForm, deliveryLng: e.target.value })}
                />
                <input
                  className="cmd-input"
                  placeholder="Delivery note"
                  value={reqForm.deliveryNote}
                  onChange={(e) => setReqForm({ ...reqForm, deliveryNote: e.target.value })}
                />
                <button
                  type="submit"
                  disabled={busy === "req"}
                  className="col-span-2 rounded-lg bg-dred py-1.5 text-[12.5px] font-semibold text-white disabled:opacity-50"
                >
                  Submit relief request
                </button>
              </form>
            )}
          </section>
        </>
      )}
    </div>
  );
}
