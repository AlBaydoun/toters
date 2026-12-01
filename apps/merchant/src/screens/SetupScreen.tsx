import { useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";

/**
 * Set a password from the one-time link in the approval email. Used by shop
 * owners and couriers alike. The token arrives in the URL fragment, which the
 * browser never sends to a server, so it stays out of access logs; it is
 * removed from the address bar once read.
 */
export function SetupScreen({ token, onDone }: { token: string; onDone: (accountType: string) => void }) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== repeat) {
      setError("Die Passwörter stimmen nicht überein.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.setupPassword(token, password);
      onDone(result.accountType);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Das hat nicht geklappt.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 400, margin: "64px auto", padding: 20 }}>
      <form className="card" style={{ display: "grid", gap: 12 }} onSubmit={submit}>
        <h1 style={{ margin: 0 }}>Passwort festlegen</h1>
        <p className="muted" style={{ margin: 0 }}>Mindestens 12 Zeichen. Ein Satz aus mehreren Wörtern ist sicher und gut zu merken.</p>
        <input type="password" autoComplete="new-password" minLength={12} required value={password}
          onChange={(e) => setPassword(e.target.value)} placeholder="Neues Passwort" />
        <input type="password" autoComplete="new-password" minLength={12} required value={repeat}
          onChange={(e) => setRepeat(e.target.value)} placeholder="Wiederholen" />
        {error ? <div style={{ color: "var(--danger)" }}>{error}</div> : null}
        <button className="btn-primary" disabled={busy}>{busy ? "Speichert…" : "Speichern"}</button>
      </form>
    </main>
  );
}
