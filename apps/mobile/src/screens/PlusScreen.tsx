import React, { useCallback, useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, StyleSheet, ActivityIndicator, Alert, Switch } from "react-native";
import { formatEur, formatRate } from "@liefero/shared";
import { theme } from "../lib/theme";
import { api, ApiError, type Plan, type SubscriptionState } from "../lib/api";

/**
 * Liefero Plus.
 *
 * The legal shape is visible on purpose:
 *  - The buy button says "Zahlungspflichtig abonnieren" (§312j(3) BGB). Any
 *    softer wording ("Jetzt starten") makes the contract voidable.
 *  - Starting before the 14-day withdrawal period ends needs a separate,
 *    express request (§356(4) BGB), so it is its own switch, off by default.
 *  - "Verträge hier kündigen" is always on this screen while a contract exists,
 *    and leads straight to one confirmation with "Jetzt kündigen" (§312k BGB).
 *    No retention offer sits in between.
 *  - The savings figure is shown even when it is negative.
 */
export function PlusScreen() {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [state, setState] = useState<SubscriptionState | null>(null);
  const [chosen, setChosen] = useState("PLUS_MONTHLY");
  const [immediateStart, setImmediateStart] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [p, s] = await Promise.all([api.plans(), api.subscription()]);
    setPlans(p);
    setState(s);
  }, []);

  useEffect(() => { void load().catch(() => undefined); }, [load]);

  async function subscribe() {
    setBusy(true);
    try {
      // One key per tap-through, so a retry on a flaky connection cannot
      // subscribe (and charge) twice.
      const key = `sub-${chosen}-${Date.now()}`;
      const result = await api.subscribe(chosen, immediateStart, key);
      Alert.alert(
        "Willkommen bei Plus",
        result.trialDays > 0
          ? `Die ersten ${result.trialDays} Tage sind kostenlos.`
          : "Dein Abo ist aktiv.",
      );
      await load();
    } catch (e) {
      Alert.alert("Abo nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  async function startCancellation() {
    try {
      const preview = await api.cancellationPreview();
      const effective = new Date(preview.effectiveAt).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
      Alert.alert("Plus kündigen", `${preview.note}\n\nWirksam zum ${effective}.`, [
        { text: "Zurück", style: "cancel" },
        {
          text: preview.confirmButtonLabel, // "Jetzt kündigen"
          style: "destructive",
          onPress: async () => {
            const done = await api.cancelSubscription();
            Alert.alert("Kündigung bestätigt", done.message);
            await load();
          },
        },
      ]);
    } catch (e) {
      Alert.alert("Kündigung", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    }
  }

  if (!state) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  if (state.active) {
    const s = state.savings;
    return (
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={theme.type.h1}>Liefero Plus</Text>
        <Text style={styles.muted}>
          {state.period.inTrial ? "Testphase bis " : "Aktueller Zeitraum bis "}
          {new Date(state.period.end).toLocaleDateString("de-DE")}
        </Text>

        <View style={styles.card}>
          <Text style={theme.type.h2}>Diesen Zeitraum gespart</Text>
          <Row label="Liefergebühren" value={formatEur(s.deliveryFeesSaved)} />
          <Row label="Servicegebühren" value={formatEur(s.serviceFeesSaved)} />
          <Row label="Extra-Cashback" value={formatEur(s.extraCashback)} />
          <Row label="Preis des Zeitraums" value={`− ${formatEur(s.periodPrice)}`} />
          <View style={styles.divider} />
          <Row
            label={s.net >= 0 ? "Unterm Strich gespart" : "Unterm Strich mehr bezahlt"}
            value={formatEur(Math.abs(s.net))}
            strong
          />
          {!s.paysForItself && (
            <Text style={styles.honest}>
              Plus hat sich in diesem Zeitraum noch nicht gelohnt. Das sagen wir dir lieber selbst.
            </Text>
          )}
        </View>

        {state.status === "CANCELLING" && state.cancelEffectiveAt ? (
          <Text style={styles.muted}>
            Gekündigt zum {new Date(state.cancelEffectiveAt).toLocaleDateString("de-DE")}. Bis dahin gilt Plus weiter.
          </Text>
        ) : (
          <Pressable style={styles.secondary} onPress={startCancellation} accessibilityRole="button">
            <Text style={styles.secondaryText}>{state.cancellationButtonLabel}</Text>
          </Pressable>
        )}
      </ScrollView>
    );
  }

  const plan = plans.find((p) => p.code === chosen);

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={theme.type.h1}>Liefero Plus</Text>

      {plans.map((p) => (
        <Pressable
          key={p.code}
          onPress={() => setChosen(p.code)}
          style={[styles.card, chosen === p.code && styles.cardSelected]}
          accessibilityRole="radio"
          accessibilityState={{ selected: chosen === p.code }}
        >
          <Text style={theme.type.h2}>
            {p.interval === "MONTHLY" ? "Monatlich" : "Jährlich"} · {formatEur(p.price)}
            {p.interval === "MONTHLY" ? " / Monat" : " / Jahr"}
          </Text>
          {p.benefits.freeDeliveryThreshold != null && (
            <Text style={styles.body}>Kostenlose Lieferung ab {formatEur(p.benefits.freeDeliveryThreshold)}</Text>
          )}
          {p.benefits.serviceFeeDiscountBps > 0 && (
            <Text style={styles.body}>{formatRate(p.benefits.serviceFeeDiscountBps)} weniger Servicegebühr</Text>
          )}
          {p.benefits.cashbackBoostBps > 0 && (
            <Text style={styles.body}>+{formatRate(p.benefits.cashbackBoostBps)} Cashback</Text>
          )}
          {p.terms.trial && <Text style={styles.muted}>{p.terms.trial}</Text>}
        </Pressable>
      ))}

      {plan && (
        <View style={styles.terms}>
          <Text style={styles.muted}>Mindestlaufzeit: {plan.terms.initialTermMonths} Monat(e). {plan.terms.afterInitialTerm}</Text>
          <Text style={styles.muted}>{plan.terms.cancellation}</Text>
          <Text style={styles.muted}>{plan.terms.withdrawal}</Text>
        </View>
      )}

      <View style={styles.consent}>
        <Switch value={immediateStart} onValueChange={setImmediateStart} />
        <Text style={[styles.body, { flex: 1 }]}>
          Ich verlange ausdrücklich, dass Plus sofort beginnt. Widerrufe ich, zahle ich anteilig für die Zeit bis dahin.
        </Text>
      </View>

      <Pressable style={styles.primary} onPress={subscribe} disabled={busy} accessibilityRole="button">
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryText}>Zahlungspflichtig abonnieren</Text>}
      </Pressable>
    </ScrollView>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.body, strong && styles.strong]}>{label}</Text>
      <Text style={[styles.body, strong && styles.strong]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2), gap: theme.spacing(2) },
  card: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, padding: theme.spacing(2),
    gap: theme.spacing(0.5), borderWidth: 1, borderColor: theme.colors.border,
  },
  cardSelected: { borderColor: theme.colors.primary, borderWidth: 2 },
  row: { flexDirection: "row", justifyContent: "space-between" },
  divider: { height: 1, backgroundColor: theme.colors.border, marginVertical: theme.spacing(1) },
  body: { ...theme.type.body, color: theme.colors.text },
  strong: { fontWeight: "700" },
  muted: { ...theme.type.caption, color: theme.colors.textMuted },
  honest: { ...theme.type.caption, color: theme.colors.text, marginTop: theme.spacing(1) },
  terms: { gap: theme.spacing(0.5) },
  consent: { flexDirection: "row", gap: theme.spacing(1.5), alignItems: "center" },
  primary: {
    backgroundColor: theme.colors.primary, borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(2), alignItems: "center",
  },
  primaryText: { color: "#fff", fontSize: 16, fontWeight: "700" },
  secondary: {
    borderColor: theme.colors.border, borderWidth: 1, borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(1.5), alignItems: "center",
  },
  secondaryText: { ...theme.type.body, color: theme.colors.text },
});
