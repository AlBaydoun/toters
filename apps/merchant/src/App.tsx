import { useCallback, useEffect, useState } from "react";
import { api, isSignedIn, signOut, staffRole, type StoreInfo } from "./lib/api";
import { LoginScreen } from "./screens/LoginScreen";
import { QueueScreen } from "./screens/QueueScreen";
import { MenuScreen } from "./screens/MenuScreen";
import { StatementScreen } from "./screens/StatementScreen";
import { ApplyScreen } from "./screens/ApplyScreen";
import { SetupScreen } from "./screens/SetupScreen";
import { TeamScreen } from "./screens/TeamScreen";

/** Read the setup token from the URL fragment once, then clear it from the address bar. */
function takeSetupToken(): string | null {
  const match = /[#&]token=([^&]+)/.exec(window.location.hash);
  if (!match || !window.location.pathname.endsWith("/setup")) return null;
  window.history.replaceState(null, "", window.location.pathname);
  return decodeURIComponent(match[1]!);
}

type Tab = "queue" | "menu" | "statement" | "team";

// Read once, at load. Reading it inside a state initialiser broke in React's
// development mode, which runs initialisers twice: the first run cleared the
// token from the URL, the second found nothing.
const initialSetupToken = takeSetupToken();

export default function App() {
  const [signedIn, setSignedIn] = useState(isSignedIn());
  const [setupToken, setSetupToken] = useState<string | null>(initialSetupToken);
  const [applying, setApplying] = useState(() => window.location.pathname.endsWith("/partner-werden"));
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("queue");
  const [store, setStore] = useState<StoreInfo | null>(null);

  const loadStore = useCallback(async () => {
    if (!signedIn) return;
    try {
      setStore(await api.store());
    } catch {
      // A 401 has already cleared the token; drop back to the login screen.
      setSignedIn(isSignedIn());
    }
  }, [signedIn]);

  useEffect(() => { void loadStore(); }, [loadStore]);

  if (setupToken) {
    return (
      <SetupScreen
        token={setupToken}
        onDone={(accountType) => {
          setSetupToken(null);
          setNotice(accountType === "COURIER"
            ? "Passwort gespeichert. Melde dich jetzt in der Kurier-App an."
            : "Passwort gespeichert. Du kannst dich jetzt anmelden.");
        }}
      />
    );
  }

  if (!signedIn && applying) {
    return <ApplyScreen onBack={() => setApplying(false)} />;
  }

  if (!signedIn) {
    return (
      <>
        {notice ? <div className="card" style={{ maxWidth: 380, margin: "24px auto 0" }}>{notice}</div> : null}
        <LoginScreen onSignedIn={() => setSignedIn(true)} />
        <p style={{ textAlign: "center" }}>
          <button className="btn-secondary" onClick={() => setApplying(true)}>Noch kein Partner? Jetzt bewerben</button>
        </p>
      </>
    );
  }

  const canManageTeam = staffRole() === "OWNER" || staffRole() === "MANAGER";

  return (
    <div style={{ minHeight: "100vh" }}>
      <header
        style={{
          display: "flex", gap: 12, alignItems: "center", padding: "12px 20px",
          borderBottom: "1px solid var(--border)", position: "sticky", top: 0,
          background: "var(--bg)", zIndex: 10,
        }}
      >
        <strong style={{ flex: 1 }}>{store?.name ?? "Liefero Partner"}</strong>
        {(["queue", "menu", "statement", ...(canManageTeam ? ["team"] : [])] as Tab[]).map((t) => (
          <button
            key={t}
            className={tab === t ? "btn-primary" : "btn-secondary"}
            onClick={() => setTab(t)}
          >
            {t === "queue" ? "Bestellungen" : t === "menu" ? "Speisekarte" : t === "statement" ? "Abrechnung" : "Team"}
          </button>
        ))}
        <button
          className="btn-secondary"
          onClick={() => { signOut(); setSignedIn(false); }}
        >
          Abmelden
        </button>
      </header>

      {tab === "queue" ? <QueueScreen store={store} onStoreChange={loadStore} /> : null}
      {tab === "menu" ? <MenuScreen /> : null}
      {tab === "statement" ? <StatementScreen /> : null}
      {tab === "team" ? <TeamScreen /> : null}
    </div>
  );
}
