import { useCallback, useEffect, useState } from "react";
import {
  api, ApiError,
  type CourierApplication, type MerchantApplication, type OnboardingCourier, type PendingMerchant,
} from "../api";

/** Applications from shops and couriers, and the steps after approval. */
export function OnboardingScreen() {
  const [shops, setShops] = useState<MerchantApplication[]>([]);
  const [riders, setRiders] = useState<CourierApplication[]>([]);
  const [pending, setPending] = useState<PendingMerchant[]>([]);
  const [onboarding, setOnboarding] = useState<OnboardingCourier[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [a, b, c, d] = await Promise.all([
        api.applications("merchants"), api.applications("couriers"), api.pendingMerchants(), api.onboardingCouriers(),
      ]);
      setShops(a as MerchantApplication[]);
      setRiders(b as CourierApplication[]);
      setPending(c);
      setOnboarding(d);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Fehler");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try { await fn(); await load(); } catch (e) { setError(e instanceof ApiError ? e.message : "Fehler"); }
  };
  const reject = (kind: "merchants" | "couriers", id: string) => {
    const note = window.prompt("Begründung (wird gespeichert, nach 6 Monaten gelöscht):");
    if (note && note.trim().length >= 3) void act(() => api.reject(kind, id, note.trim()));
  };

  return (
    <div className="stack">
      <h1>Bewerbungen</h1>
      {error ? <div className="error">{error}</div> : null}

      <h2>Shops ({shops.length})</h2>
      {shops.map((s) => <ShopApplication key={s.id} app={s} onApprove={(body) => act(() => api.approveMerchant(s.id, body))} onReject={() => reject("merchants", s.id)} />)}

      <h2>Kuriere ({riders.length})</h2>
      {riders.map((r) => (
        <div key={r.id} className="card row">
          <div className="grow">
            <strong>{r.firstName} {r.lastName}</strong> · {r.vehicle} · {r.hoursPerWeek} h/Woche
            <div className="muted">{r.email} · {r.phone} · geboren {new Date(r.dateOfBirth).toLocaleDateString("de-DE")}</div>
          </div>
          <button className="btn-primary" onClick={() => act(() => api.approveCourier(r.id))}>Einladen</button>
          <button className="btn-danger" onClick={() => reject("couriers", r.id)}>Absagen</button>
        </div>
      ))}

      <h2>Shops vor der Freischaltung ({pending.length})</h2>
      <p className="muted" style={{ margin: 0 }}>
        Erst freischalten, wenn Ausweis, Handelsregister und Auszahlungskonto geprüft sind (Art. 30 DSA).
      </p>
      {pending.map((m) => <VerifyShop key={m.id} shop={m} onVerify={() => act(() => api.verifyMerchant(m.id))} />)}

      <h2>Kuriere vor dem Start ({onboarding.length})</h2>
      {onboarding.map((c) => (
        <div key={c.id} className="card row">
          <div className="grow">
            <strong>{c.firstName} {c.lastName}</strong> · {c.vehicle}
            <div className="muted">
              {c.passwordSet ? "Passwort gesetzt" : "Passwort noch nicht gesetzt"} ·
              {c.ageCheckCertifiedAt ? " Ausweisschulung erledigt" : " Ausweisschulung offen"}
            </div>
          </div>
          <button className="btn-primary" disabled={!c.passwordSet}
            title="Erst nach Vertragsunterschrift und Einweisung"
            onClick={() => window.confirm("Vertrag unterschrieben und Einweisung erledigt?") && act(() => api.activateCourier(c.id))}>
            Freischalten
          </button>
        </div>
      ))}
    </div>
  );
}

function ShopApplication({ app, onApprove, onReject }: {
  app: MerchantApplication;
  onApprove: (body: { citySlug: string; registrationNo?: string; vatId?: string; latitude?: number; longitude?: number }) => void;
  onReject: () => void;
}) {
  const [citySlug, setCitySlug] = useState("leipzig");
  const [registrationNo, setRegistrationNo] = useState(app.registrationNo ?? "");
  const [vatId, setVatId] = useState(app.vatId ?? "");
  const [coords, setCoords] = useState(app.latitude != null ? `${app.latitude}, ${app.longitude}` : "");

  function approve() {
    const [lat, lng] = coords.split(",").map((x) => Number(x.trim()));
    onApprove({
      citySlug,
      registrationNo: registrationNo || undefined,
      vatId: vatId || undefined,
      ...(Number.isFinite(lat) && Number.isFinite(lng) ? { latitude: lat, longitude: lng } : {}),
    });
  }

  return (
    <div className="card stack">
      <div className="row">
        <strong className="grow">{app.businessName} {app.legalForm}</strong>
        <span className="tag">{app.storeType}</span>
      </div>
      <div className="muted">
        {app.street} {app.houseNumber}, {app.postalCode} {app.city} · {app.contactName}, {app.contactEmail}, {app.contactPhone}
        {app.menuUrl ? <> · <a href={app.menuUrl} target="_blank" rel="noreferrer noopener">Sortiment</a></> : null}
      </div>
      <div className="row">
        <input style={{ width: 120 }} value={citySlug} onChange={(e) => setCitySlug(e.target.value)} placeholder="Stadt (slug)" />
        <input style={{ width: 160 }} value={registrationNo} onChange={(e) => setRegistrationNo(e.target.value)} placeholder="HRB …" />
        <input style={{ width: 150 }} value={vatId} onChange={(e) => setVatId(e.target.value)} placeholder="DE…" />
        <input style={{ width: 200 }} value={coords} onChange={(e) => setCoords(e.target.value)} placeholder="Breite, Länge" />
      </div>
      <div className="row">
        <button className="btn-primary" onClick={approve}>Annehmen</button>
        <button className="btn-danger" onClick={onReject}>Absagen</button>
        <span className="muted" style={{ fontSize: 13 }}>Annehmen legt den Shop an (noch nicht verkaufsbereit) und schickt den Einrichtungslink.</span>
      </div>
    </div>
  );
}

function VerifyShop({ shop, onVerify }: { shop: PendingMerchant; onVerify: () => void }) {
  const [checks, setChecks] = useState({ id: false, register: false, payout: false });
  const all = checks.id && checks.register && checks.payout;
  return (
    <div className="card stack">
      <strong>{shop.legalName}</strong>
      <div className="muted">{shop.legalAddress} · {shop.registrationNo} · {shop.vatId} · {shop.contactEmail}</div>
      <div className="row">
        {([["id", "Ausweis geprüft"], ["register", "Handelsregister geprüft"], ["payout", "Auszahlungskonto geprüft"]] as const).map(([k, label]) => (
          <label key={k} className="row" style={{ gap: 6 }}>
            <input type="checkbox" style={{ width: "auto" }} checked={checks[k]} onChange={(e) => setChecks({ ...checks, [k]: e.target.checked })} />
            {label}
          </label>
        ))}
        <button className="btn-primary" disabled={!all} onClick={onVerify}>Freischalten</button>
      </div>
    </div>
  );
}
