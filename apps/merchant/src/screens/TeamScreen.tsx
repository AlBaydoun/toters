import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, staffRole, type StaffMember, type StaffRole } from "../lib/api";

const ROLE_LABEL: Record<StaffRole, string> = { OWNER: "Inhaber:in", MANAGER: "Leitung", STAFF: "Theke" };

/**
 * The shop's own team. Invitations go out as one-time links: each person sets
 * their own password. Managers can add counter staff; owners can add anyone.
 * Disabling someone signs them out everywhere, at once.
 */
export function TeamScreen() {
  const me = staffRole();
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [form, setForm] = useState({ email: "", firstName: "", lastName: "", role: "STAFF" as StaffRole });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(() => api.staff().then(setStaff).catch((e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    try { await fn(); if (done) setNotice(done); await load(); } catch (e) { setError(e instanceof ApiError ? e.message : "Fehler"); }
  };

  function invite(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      await api.inviteStaff({ ...form, lastName: form.lastName || undefined });
      setForm({ email: "", firstName: "", lastName: "", role: "STAFF" });
    }, "Einladung verschickt.");
  }

  const roles: StaffRole[] = me === "OWNER" ? ["STAFF", "MANAGER", "OWNER"] : ["STAFF"];

  return (
    <main style={{ maxWidth: 820, margin: "0 auto", padding: 20, display: "grid", gap: 16 }}>
      <h1 style={{ margin: 0 }}>Team</h1>
      {error ? <div style={{ color: "var(--danger)" }}>{error}</div> : null}
      {notice ? <div className="muted">{notice}</div> : null}
      <form className="card" style={{ display: "grid", gap: 10 }} onSubmit={invite}>
        <strong>Jemanden einladen</strong>
        <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
          <input style={{ flex: 2, minWidth: 200 }} type="email" required placeholder="E-Mail" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <input style={{ flex: 1, minWidth: 120 }} required placeholder="Vorname" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />
          <input style={{ flex: 1, minWidth: 120 }} placeholder="Nachname" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as StaffRole })}>
            {roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
          </select>
          <button className="btn-primary">Einladen</button>
        </div>
      </form>

      {staff.map((s) => {
        const manageable = !s.isYou && (me === "OWNER" || s.role === "STAFF");
        return (
          <div key={s.id} className="card row" style={{ gap: 12, opacity: s.disabledAt ? 0.55 : 1 }}>
            <div style={{ flex: 1 }}>
              <strong>{[s.firstName, s.lastName].filter(Boolean).join(" ") || s.email}</strong>{s.isYou ? " (du)" : ""}
              <div className="muted" style={{ fontSize: 14 }}>
                {s.email} · {s.setUp ? (s.lastLoginAt ? `zuletzt ${new Date(s.lastLoginAt).toLocaleDateString("de-DE")}` : "noch nicht angemeldet") : "Einladung offen"}
              </div>
            </div>
            {manageable && me === "OWNER" ? (
              <select value={s.role} onChange={(e) => act(() => api.updateStaff(s.id, { role: e.target.value as StaffRole }))}>
                {(["STAFF", "MANAGER", "OWNER"] as StaffRole[]).map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}
              </select>
            ) : <span className="muted">{ROLE_LABEL[s.role]}</span>}
            {manageable ? (
              <button className={s.disabledAt ? "btn-secondary" : "btn-danger"}
                onClick={() => act(() => api.updateStaff(s.id, { disabled: !s.disabledAt }), s.disabledAt ? "Wieder aktiv." : "Gesperrt und abgemeldet.")}>
                {s.disabledAt ? "Entsperren" : "Sperren"}
              </button>
            ) : null}
          </div>
        );
      })}
    </main>
  );
}
