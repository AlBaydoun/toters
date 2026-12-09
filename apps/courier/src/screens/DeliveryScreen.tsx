import React, { useCallback, useEffect, useState } from "react";
import { View, Text, Pressable, StyleSheet, Alert, ScrollView, ActivityIndicator } from "react-native";
import { api, ApiError, type CourierJob } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";
import { startMaskedCall } from "../lib/call";

const theme = {
  bg: "#14201B", surface: "#1D2C26", text: "#F4F7F5",
  muted: "#93A39C", accent: "#3FBF8F", danger: "#E06B52",
};

/**
 * The active delivery. The courier drives the order forward from here.
 *
 * The completion button refuses to finish an age-restricted order without a
 * recorded ID check — the API enforces the same rule, but blocking it in the UI
 * means the courier finds out before they've handed over the goods rather than
 * after.
 */
export function DeliveryScreen({ route, navigation }: ScreenProps<"Delivery">) {
  const { orderId } = route.params;
  const [job, setJob] = useState<CourierJob | null>(null);
  const [busy, setBusy] = useState(false);

  // Loaded from the server rather than assumed. This screen used to start
  // from a hard-coded status with no age requirement, so the ID-check banner
  // could never appear and the courier learned about it only at the door.
  const load = useCallback(async () => setJob(await api.job(orderId)), [orderId]);
  useEffect(() => {
    const unsubscribe = navigation.addListener("focus", () => void load().catch(() => undefined));
    void load().catch(() => undefined);
    return unsubscribe;
  }, [load, navigation]);

  async function run(fn: () => Promise<unknown>, after?: () => void) {
    setBusy(true);
    try {
      await fn();
      await load();
      after?.();
    } catch (e) {
      Alert.alert("Nicht möglich", e instanceof ApiError ? e.message : "Unbekannter Fehler");
    } finally {
      setBusy(false);
    }
  }

  function completeDelivery() {
    if (!job) return;
    if (job.requiredAge != null && !job.ageVerified) {
      navigation.navigate("AgeCheck", { orderId, requiredAge: job.requiredAge });
      return;
    }
    void run(() => api.transition(orderId, "DELIVERED"), () => {
      Alert.alert("Geliefert", "Gut gemacht.");
      navigation.replace("Shift");
    });
  }

  if (!job) {
    return (
      <View style={[styles.container, styles.content]}>
        <ActivityIndicator color={theme.accent} />
      </View>
    );
  }

  const collecting = job.status === "AWAITING_COURIER" || job.status === "PREPARING";

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.heading}>Aktuelle Lieferung</Text>
      <Text style={styles.status}>{job.reference} · {statusLabel(job.status)}</Text>

      {job.requiredAge != null ? (
        <Pressable
          style={[styles.ageBanner, job.ageVerified && styles.ageBannerDone]}
          onPress={() => navigation.navigate("AgeCheck", { orderId, requiredAge: job.requiredAge! })}
        >
          <Text style={styles.ageText}>
            {job.ageVerified ? "Altersnachweis erfasst" : `Ausweiskontrolle erforderlich — ab ${job.requiredAge}`}
          </Text>
        </Pressable>
      ) : null}

      {collecting
        ? job.pickups.map((p, i) => (
            <View key={p.merchantId} style={styles.stop}>
              <Text style={styles.stopTitle}>
                {job.multiStore ? `Abholung ${i + 1} von ${job.pickups.length}: ` : "Abholung: "}{p.name}
              </Text>
              <Text style={styles.status}>{p.address} · {p.itemCount} Artikel</Text>
              {p.pickedUp ? (
                <Text style={styles.done}>Abgeholt</Text>
              ) : job.multiStore ? (
                <Pressable
                  style={[styles.button, !p.ready && styles.buttonDisabled]}
                  disabled={busy || !p.ready || job.status !== "AWAITING_COURIER"}
                  onPress={() => run(() => api.pickedUpAt(orderId, p.merchantId))}
                >
                  <Text style={styles.buttonText}>{p.ready ? "Hier abgeholt" : "Wird noch vorbereitet"}</Text>
                </Pressable>
              ) : null}
            </View>
          ))
        : null}

      {collecting && !job.multiStore && job.status === "AWAITING_COURIER" ? (
        <Pressable style={styles.button} onPress={() => run(() => api.transition(orderId, "OUT_FOR_DELIVERY"))} disabled={busy}>
          <Text style={styles.buttonText}>Abgeholt — losfahren</Text>
        </Pressable>
      ) : null}

      <View style={styles.stop}>
        <Text style={styles.stopTitle}>Übergabe: {job.dropoff.street}</Text>
        {job.dropoff.instructions.length > 0 ? (
          <Text style={styles.done}>{job.dropoff.instructions.join(" · ")}</Text>
        ) : null}
        {job.dropoff.orderNote ? <Text style={styles.status}>„{job.dropoff.orderNote}“</Text> : null}
        <Text style={styles.status}>
          {[job.dropoff.floor && `Etage ${job.dropoff.floor}`, job.dropoff.entryCode && `Code ${job.dropoff.entryCode}`]
            .filter(Boolean)
            .join(" · ") || `${job.dropoff.postalCode} ${job.dropoff.city}`}
        </Text>
        {job.dropoff.note ? <Text style={styles.status}>Hinweis: {job.dropoff.note}</Text> : null}
      </View>

      <Pressable style={styles.chatButton} onPress={() => navigation.navigate("Chat", { orderId })}>
        <Text style={styles.chatText}>Mit dem Kunden chatten</Text>
      </Pressable>
      {/* Through the platform's number: neither side sees the other's. */}
      <Pressable style={[styles.chatButton, { marginTop: 8 }]} onPress={() => void startMaskedCall(orderId)}>
        <Text style={styles.chatText}>Kund:in anrufen</Text>
      </Pressable>

      {job.status === "OUT_FOR_DELIVERY" ? (
        <Pressable style={styles.button} onPress={completeDelivery} disabled={busy}>
          <Text style={styles.buttonText}>Übergeben</Text>
        </Pressable>
      ) : null}

      <Text style={styles.hint}>
        Ist ein Artikel nicht verfügbar, schlage einen Ersatz vor. Der Kunde muss zustimmen —
        ohne Zustimmung wird der Artikel entfernt und erstattet.
      </Text>
    </ScrollView>
  );
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    PREPARING: "Wird vorbereitet",
    AWAITING_COURIER: "Bereit zur Abholung",
    OUT_FOR_DELIVERY: "Unterwegs",
    DELIVERED: "Geliefert",
  };
  return labels[status] ?? status;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.bg },
  content: { padding: 20, gap: 16 },
  heading: { color: theme.text, fontSize: 24, fontWeight: "700" },
  status: { color: theme.muted, fontSize: 14 },
  ageBanner: { backgroundColor: theme.danger, borderRadius: 12, padding: 16 },
  ageBannerDone: { backgroundColor: theme.surface },
  ageText: { color: theme.text, fontSize: 15, fontWeight: "600" },
  button: { backgroundColor: theme.accent, borderRadius: 12, paddingVertical: 18, alignItems: "center" },
  buttonText: { color: "#0B1512", fontSize: 16, fontWeight: "700" },
  hint: { color: theme.muted, fontSize: 12, lineHeight: 18 },
  chatButton: { backgroundColor: theme.surface, borderRadius: 12, paddingVertical: 16, alignItems: "center" },
  chatText: { color: theme.text, fontSize: 16, fontWeight: "600" },
  stop: { backgroundColor: theme.surface, borderRadius: 12, padding: 16, gap: 8 },
  stopTitle: { color: theme.text, fontSize: 16, fontWeight: "700" },
  done: { color: theme.accent, fontSize: 14, fontWeight: "600" },
  buttonDisabled: { opacity: 0.5 },
});
