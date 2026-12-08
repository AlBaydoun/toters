import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, type AuditEntry, type Role, type StaffMember } from "../api";

/** Owners: invite staff, change roles, disable accounts. */
export function TeamScreen() {
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [form, setForm] = useState({ email: "", name: "", role: "SUPPORT" as Role });
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api.staff().then(setStaff).catch((e) => setError(e.message)), []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try { await fn(); await load(); } catch (e) { setError(e instanceof ApiError ? e.message : "Fehler"); }
  };

  function invite(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      await api.inviteStaff(form);
      setForm({ email: "", name: "", role: "SUPPORT" });
    });
  }

  return (
    <div className="stack">
      <h1>Team</h1>
      {error ? <div className="error">{error}</div> : null}
      <form className="card row" onSubmit={invite}>
        <input style={{ width: 220 }} type="email" required placeholder="E-Mail" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <input style={{ width: 200 }} required placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <select style={{ width: 140 }} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
          <option value="SUPPORT">Support</option><option value="OPS">Operations</option><option value="OWNER">Owner</option>
        </select>
        <button className="btn-primary">Einladen</button>
      </form>
      <table>
        <thead><tr><th>Name</th><th>Rolle</th><th>Zuletzt angemeldet</th><th /></tr></thead>
        <tbody>
          {staff.map((s) => (
            <tr key={s.id} style={{ opacity: s.disabledAt ? 0.5 : 1 }}>
              <td>{s.name}<div className="muted">{s.email}</div></td>
              <td>
                <select value={s.role} onChange={(e) => act(() => api.updateStaff(s.id, { role: e.target.value as Role }))}>
                  <option value="SUPPORT">Support</option><option value="OPS">Operations</option><option value="OWNER">Owner</option>
                </select>
              </td>
              <td className="muted">{s.lastLoginAt ? new Date(s.lastLoginAt).toLocaleString("de-DE") : "noch nie"}</td>
              <td>
                <button className={s.disabledAt ? "btn-secondary" : "btn-danger"}
                  onClick={() => act(() => api.updateStaff(s.id, { disabled: !s.disabledAt }))}>
                  {s.disabledAt ? "Aktivieren" : "Sperren"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Owners: who did what. Every staff request is logged, reads included. */
export function AuditScreen() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [staff, setStaff] = useState<StaffMember[]>([]);
  useEffect(() => {
    void api.audit().then(setRows).catch(() => undefined);
    void api.staff().then(setStaff).catch(() => undefined);
  }, []);
  const name = (id: string | null) => staff.find((s) => s.id === id)?.name ?? id ?? "?";
  return (
    <div className="stack">
      <h1>Protokoll</h1>
      <table>
        <thead><tr><th>Zeit</th><th>Wer</th><th>Aktion</th><th>Objekt</th><th>Status</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="muted">{new Date(r.createdAt).toLocaleString("de-DE")}</td>
              <td>{name(r.actorId)}</td>
              <td><code>{r.action}</code></td>
              <td><code>{r.entityId}</code></td>
              <td>{r.metadata?.statusCode ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
