import { useState } from "react";
import { isSignedIn, role, signOut, type Role } from "./api";
import { LoginScreen, SetupScreen } from "./screens/Auth";
import { SupportScreen } from "./screens/Support";
import { OnboardingScreen } from "./screens/Onboarding";
import { AuditScreen, TeamScreen } from "./screens/Team";

type Tab = "support" | "onboarding" | "team" | "audit";
const TABS: { key: Tab; label: string; roles: Role[] }[] = [
  { key: "support", label: "Problemmeldungen", roles: ["SUPPORT", "OWNER"] },
  { key: "onboarding", label: "Bewerbungen", roles: ["OPS", "OWNER"] },
  { key: "team", label: "Team", roles: ["OWNER"] },
  { key: "audit", label: "Protokoll", roles: ["OWNER"] },
];

/** The setup token arrives in the URL fragment, which is never sent to a server. */
function takeSetupToken(): string | null {
  const match = /[#&]token=([^&]+)/.exec(window.location.hash);
  if (!match || !window.location.pathname.endsWith("/setup")) return null;
  window.history.replaceState(null, "", "/");
  return decodeURIComponent(match[1]!);
}

// Read once, at load. Reading it inside a state initialiser broke in React's
// development mode, which runs initialisers twice: the first run cleared the
// token from the URL, the second found nothing.
const initialSetupToken = takeSetupToken();

export default function App() {
  const [signedIn, setSignedIn] = useState(isSignedIn());
  const [setupToken, setSetupToken] = useState(initialSetupToken);
  const [notice, setNotice] = useState<string | null>(null);
  const mine = TABS.filter((t) => t.roles.includes(role() ?? "SUPPORT"));
  const [tab, setTab] = useState<Tab>(mine[0]?.key ?? "support");

  if (setupToken) {
    return <SetupScreen token={setupToken} onDone={() => { setSetupToken(null); setNotice("Eingerichtet. Melde dich jetzt mit Passwort und Code an."); }} />;
  }
  if (!signedIn) return <LoginScreen notice={notice} onSignedIn={() => { setSignedIn(true); window.location.reload(); }} />;

  return (
    <>
      <header className="row" style={{ padding: "10px 20px", borderBottom: "1px solid var(--border)", background: "var(--surface)" }}>
        <strong className="grow">Liefero Admin</strong>
        {mine.map((t) => (
          <button key={t.key} className={tab === t.key ? "btn-primary" : "btn-secondary"} onClick={() => setTab(t.key)}>{t.label}</button>
        ))}
        <button className="btn-secondary" onClick={() => { signOut(); setSignedIn(false); }}>Abmelden</button>
      </header>
      <main>
        {tab === "support" ? <SupportScreen /> : null}
        {tab === "onboarding" ? <OnboardingScreen /> : null}
        {tab === "team" ? <TeamScreen /> : null}
        {tab === "audit" ? <AuditScreen /> : null}
      </main>
    </>
  );
}
