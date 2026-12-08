import { useCallback, useEffect, useState } from "react";
import { formatEur } from "@liefero/shared";
import { api, ApiError, type SupportCase } from "../api";

const KIND: Record<string, string> = {
  MISSING_ITEM: "Fehlt", WRONG_ITEM: "Falscher Artikel", DAMAGED_ITEM: "Beschädigt",
  QUALITY: "Qualität", LATE: "Verspätung", OTHER: "Sonstiges",
};

/**
 * Problem reports waiting for a person, the closest promised answer first.
 * Approving refunds by the customer's chosen remedy; declining needs a reason
 * the customer will read.
 */
export function SupportScreen() {
  const [status, setStatus] = useState<"OPEN" | "RESOLVED" | "REJECTED">("OPEN");
  const [cases, setCases] = useState<SupportCase[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.supportCases(status).then(setCases).catch((e) => setError(String(e.message))), [status]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="stack">
      <div className="row">
        <h1 className="grow">Problemmeldungen</h1>
        {(["OPEN", "RESOLVED", "REJECTED"] as const).map((s) => (
          <button key={s} className={status === s ? "btn-primary" : "btn-secondary"} onClick={() => setStatus(s)}>
            {s === "OPEN" ? "Offen" : s === "RESOLVED" ? "Erstattet" : "Abgelehnt"}
          </button>
        ))}
      </div>
      {error ? <div className="error">{error}</div> : null}
      {cases.length === 0 ? <div className="muted">Nichts zu tun.</div> : null}
      {cases.map((c) => <CaseCard key={c.id} item={c} onChange={load} />)}
    </div>
  );
}

function CaseCard({ item, onChange }: { item: SupportCase; onChange: () => void }) {
  const [amount, setAmount] = useState((item.claimedAmount / 100).toFixed(2));
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function resolve(approve: boolean) {
    setBusy(true);
    setError(null);
    try {
      const cents = Math.round(Number(amount.replace(",", ".")) * 100);
      await api.resolveCase(item.id, approve ? { approve, amount: cents, note: note || undefined } : { approve, note });
      onChange();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Fehler");
    } finally {
      setBusy(false);
    }
  }

  const claimed = item.items.map((c) => {
    const line = item.order.items.find((l) => l.id === c.orderItemId);
    return `${c.quantity}× ${line?.nameSnapshot ?? "?"}`;
  });

  return (
    <div className="card stack">
      <div className="row">
        <strong className="grow">{item.order.reference} · {KIND[item.kind] ?? item.kind}</strong>
        {item.overdue ? <span className="tag tag-danger">überfällig</span> : null}
        <span className="tag">{item.remedy === "CREDIT" ? "möchte Guthaben" : "möchte Geld zurück"}</span>
      </div>
      <div className="muted">
        Gemeldet {new Date(item.createdAt).toLocaleString("de-DE")} · Antwort versprochen bis {new Date(item.respondBy).toLocaleString("de-DE")} ·
        Grund für manuelle Prüfung: <code>{item.decision}</code>
      </div>
      {claimed.length > 0 ? <div>{claimed.join(", ")} — Wert {formatEur(item.claimedAmount)}</div> : null}
      {item.description ? <blockquote style={{ margin: 0 }}>„{item.description}“</blockquote> : null}
      {item.photoUrls.length > 0 ? (
        <div className="row">
          {item.photoUrls.map((url) => (
            <a key={url} href={url} target="_blank" rel="noreferrer noopener">
              <img src={url} alt="Foto vom Kunden" style={{ width: 96, height: 96, objectFit: "cover", borderRadius: 8 }} />
            </a>
          ))}
        </div>
      ) : null}
      <div className="muted">Bestellwert {formatEur(item.order.grandTotal)}</div>
      {item.status === "OPEN" ? (
        <>
          <div className="row">
            <label className="row">Betrag (€) <input style={{ width: 120 }} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
            <input className="grow" placeholder="Notiz an den Kunden (Pflicht bei Ablehnung)" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div className="row">
            <button className="btn-primary" disabled={busy} onClick={() => resolve(true)}>Erstatten</button>
            <button className="btn-danger" disabled={busy || note.trim().length < 3} onClick={() => resolve(false)}>Ablehnen</button>
          </div>
          <div className="muted" style={{ fontSize: 13 }}>
            Mehr als gemeldet wird als Kulanz-Guthaben gebucht. Erstattungen werden mit deinem Namen protokolliert.
          </div>
        </>
      ) : (
        <div className="muted">{item.status === "RESOLVED" ? `Erstattet: ${formatEur(item.refundedAmount)}` : "Abgelehnt"}</div>
      )}
      {error ? <div className="error">{error}</div> : null}
    </div>
  );
}
