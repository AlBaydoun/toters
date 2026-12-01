import { useState, type FormEvent } from "react";
import { api, ApiError, type PartnerApplication } from "../lib/api";

const TYPES = [
  ["RESTAURANT", "Restaurant"], ["CAFE", "Café"], ["GROCERY", "Lebensmittel"],
  ["PHARMACY", "Apotheke"], ["RETAIL", "Einzelhandel"], ["CONVENIENCE", "Kiosk / Späti"],
] as const;

/**
 * "Partner werden". Asks for the trader information a marketplace must hold
 * under DSA Art. 30 — legal name and form, register and VAT numbers, address,
 * contact — and the trader's self-certification. ID documents and the payout
 * account are verified afterwards with our team, not uploaded here.
 */
export function ApplyScreen({ onBack }: { onBack: () => void }) {
  const [form, setForm] = useState<Record<string, string>>({ storeType: "RESTAURANT", legalForm: "GmbH" });
  const [certified, setCertified] = useState(false);
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const set = (key: string) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState("sending");
    setError(null);
    try {
      const optional = (k: string) => (form[k]?.trim() ? form[k]!.trim() : undefined);
      await api.applyAsPartner({
        businessName: form.businessName ?? "", legalForm: form.legalForm ?? "",
        registrationNo: optional("registrationNo"), vatId: optional("vatId"),
        street: form.street ?? "", houseNumber: form.houseNumber ?? "", postalCode: form.postalCode ?? "", city: form.city ?? "",
        storeType: form.storeType as PartnerApplication["storeType"],
        website: optional("website"), menuUrl: optional("menuUrl"),
        contactName: form.contactName ?? "", contactEmail: form.contactEmail ?? "", contactPhone: form.contactPhone ?? "",
        selfCertification: true,
      });
      setState("sent");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Senden fehlgeschlagen.");
      setState("idle");
    }
  }

  if (state === "sent") {
    return (
      <main style={{ maxWidth: 520, margin: "48px auto", padding: 20 }}>
        <h1>Danke!</h1>
        <p>Wir prüfen deine Angaben und melden uns innerhalb von drei Werktagen per E-Mail.</p>
        <button className="btn-secondary" onClick={onBack}>Zurück zur Anmeldung</button>
      </main>
    );
  }

  const input = (key: string, label: string, props: Record<string, unknown> = {}) => (
    <label style={{ display: "grid", gap: 4 }}>
      <span className="muted" style={{ fontSize: 14 }}>{label}</span>
      <input value={form[key] ?? ""} onChange={set(key)} {...props} />
    </label>
  );

  return (
    <main style={{ maxWidth: 560, margin: "32px auto", padding: 20 }}>
      <h1>Partner werden</h1>
      <p className="muted">Mehr Bestellungen, ohne eigene Fahrer: Wir liefern und kümmern uns um den Kundenservice.</p>
      <form className="card" style={{ display: "grid", gap: 12 }} onSubmit={submit}>
        {input("businessName", "Name des Geschäfts", { required: true })}
        <div className="row" style={{ gap: 12 }}>
          {input("legalForm", "Rechtsform (z. B. GmbH, e.K., Einzelunternehmen)", { required: true })}
          <label style={{ display: "grid", gap: 4 }}>
            <span className="muted" style={{ fontSize: 14 }}>Art</span>
            <select value={form.storeType} onChange={set("storeType")}>
              {TYPES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        </div>
        {input("registrationNo", "Handelsregisternummer (falls eingetragen)")}
        {input("vatId", "USt-IdNr. (falls vorhanden)", { placeholder: "DE123456789", pattern: "DE[0-9]{9}" })}
        <div className="row" style={{ gap: 12 }}>
          {input("street", "Straße", { required: true })}
          {input("houseNumber", "Nr.", { required: true })}
        </div>
        <div className="row" style={{ gap: 12 }}>
          {input("postalCode", "PLZ", { required: true, pattern: "[0-9]{5}" })}
          {input("city", "Ort", { required: true })}
        </div>
        {input("menuUrl", "Link zur Speisekarte oder zum Sortiment", { type: "url" })}
        {input("website", "Website", { type: "url" })}
        {input("contactName", "Ansprechperson", { required: true })}
        {input("contactEmail", "E-Mail", { required: true, type: "email" })}
        {input("contactPhone", "Telefon", { required: true, type: "tel" })}
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <input type="checkbox" checked={certified} onChange={(e) => setCertified(e.target.checked)} style={{ width: "auto", marginTop: 4 }} />
          <span style={{ fontSize: 14 }}>
            Ich versichere, nur Produkte anzubieten, die dem geltenden Recht entsprechen — einschließlich vollständiger
            Allergenangaben für Lebensmittel (Art. 30 DSA).
          </span>
        </label>
        {error ? <div style={{ color: "var(--danger)" }}>{error}</div> : null}
        <button className="btn-primary" disabled={!certified || state === "sending"}>
          {state === "sending" ? "Wird gesendet…" : "Bewerbung senden"}
        </button>
        <button type="button" className="btn-secondary" onClick={onBack}>Zurück</button>
      </form>
    </main>
  );
}
