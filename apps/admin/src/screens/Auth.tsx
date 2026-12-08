import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";

/** Sign-in: password and the current code from the authenticator app. */
export function LoginScreen({ onSignedIn, notice }: { onSignedIn: () => void; notice?: string | null }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(email.trim(), password, code.trim());
      onSignedIn();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Anmeldung fehlgeschlagen.");
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 380, marginTop: 64 }}>
      <form className="card stack" onSubmit={submit}>
        <h1>Liefero Admin</h1>
        {notice ? <div className="muted">{notice}</div> : null}
        <input type="email" autoComplete="username" placeholder="E-Mail" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <input type="password" autoComplete="current-password" placeholder="Passwort" value={password} onChange={(e) => setPassword(e.target.value)} required />
        <input inputMode="numeric" autoComplete="one-time-code" placeholder="6-stelliger Code" maxLength={6}
          value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required />
        {error ? <div className="error">{error}</div> : null}
        <button className="btn-primary" disabled={busy || code.length !== 6}>{busy ? "…" : "Anmelden"}</button>
      </form>
    </main>
  );
}

/**
 * First-time setup from the invitation link: scan the secret into an
 * authenticator app, then set a password and confirm with a code. The link is
 * used up only when the code checks out, so a typo can simply be retried.
 */
export function SetupScreen({ token, onDone }: { token: string; onDone: () => void }) {
  const [secret, setSecret] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.setupTotp(token).then(setSecret).catch((err) => setError(err instanceof ApiError ? err.message : "Link ungültig."));
  }, [token]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== repeat) return setError("Die Passwörter stimmen nicht überein.");
    setError(null);
    try {
      await api.setupPassword(token, password, code.trim());
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Das hat nicht geklappt.");
    }
  }

  return (
    <main style={{ maxWidth: 460, marginTop: 48 }}>
      <form className="card stack" onSubmit={submit}>
        <h1>Konto einrichten</h1>
        {secret ? (
          <>
            <div>
              <strong>1. Authenticator-App einrichten</strong>
              <p className="muted" style={{ margin: "4px 0" }}>
                Füge in deiner Authenticator-App (z. B. Aegis, 1Password, Google Authenticator) ein Konto mit diesem Schlüssel hinzu:
              </p>
              <code style={{ fontSize: 17, letterSpacing: 1 }}>{secret.secret.match(/.{1,4}/g)?.join(" ")}</code>
              <p className="muted" style={{ margin: "4px 0" }}>
                Auf dem Handy: <a href={secret.otpauthUri}>direkt in der App öffnen</a>
              </p>
            </div>
            <strong>2. Passwort festlegen (mindestens 12 Zeichen)</strong>
            <input type="password" autoComplete="new-password" minLength={12} required placeholder="Passwort" value={password} onChange={(e) => setPassword(e.target.value)} />
            <input type="password" autoComplete="new-password" minLength={12} required placeholder="Wiederholen" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            <strong>3. Code aus der App eingeben</strong>
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} required placeholder="123456" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
            <button className="btn-primary" disabled={code.length !== 6}>Einrichten</button>
          </>
        ) : null}
        {error ? <div className="error">{error}</div> : null}
      </form>
    </main>
  );
}
