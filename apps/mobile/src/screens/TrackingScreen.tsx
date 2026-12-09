import React, { useEffect, useState } from "react";
import { View, Text, Pressable, ActivityIndicator, StyleSheet, Alert, ScrollView } from "react-native";
import { t, formatEur } from "@liefero/shared";
import { theme } from "../lib/theme";
import { type CancelResult, api, type Tracking } from "../lib/api";
import { DeliveryMap } from "../components/DeliveryMap";
import { registerForPush } from "../lib/push";
import { CourierBadge } from "../components/CourierBadge";
import { startMaskedCall } from "../lib/call";
import type { ScreenProps } from "../lib/navigation";

const STEPS = ["AWAITING_MERCHANT", "PREPARING", "AWAITING_COURIER", "OUT_FOR_DELIVERY", "DELIVERED"];

export function TrackingScreen({ route, navigation }: ScreenProps<"Tracking">) {
  const { orderId } = route.params;
  const [tracking, setTracking] = useState<Tracking | null>(null);
  // The moment push obviously helps: an order is on its way. Asked once.
  useEffect(() => { void registerForPush(true).catch(() => undefined); }, []);

  useEffect(() => {
    let active = true;
    async function poll() {
      try {
        const result = await api.tracking(orderId);
        if (active) setTracking(result);
      } catch {
        // Transient failures are expected on mobile networks; the next tick retries.
      }
    }
    void poll();
    // Polling rather than sockets: it survives backgrounding and flaky mobile
    // networks. Faster once the courier is moving, because that is the only
    // phase where a stale position is visible to the customer.
    const interval = tracking?.status === "OUT_FOR_DELIVERY" ? 10_000 : 20_000;
    const timer = setInterval(poll, interval);
    return () => { active = false; clearInterval(timer); };
  }, [orderId, tracking?.status]);

  if (!tracking) {
    return <View style={styles.centred}><ActivityIndicator color={theme.colors.primary} /></View>;
  }

  const currentStep = STEPS.indexOf(tracking.status);

  async function cancel() {
    Alert.alert(
      "Bestellung stornieren?",
      t(tracking!.cancellation.explanationKey, "de"),
      [
        { text: "Zurück", style: "cancel" },
        {
          text: "Stornieren",
          style: "destructive",
          onPress: async () => {
            const result = await api.cancelOrder(orderId);
            Alert.alert("Storniert", cancellationMessage(result));
          },
        },
      ],
    );
  }

  const showMap =
    tracking.status === "OUT_FOR_DELIVERY" ||
    tracking.status === "PREPARING" ||
    tracking.status === "AWAITING_COURIER";

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {showMap ? <DeliveryMap tracking={tracking} /> : null}

      <Text style={styles.reference}>{tracking.reference}</Text>
      <Text style={styles.status}>{t(`order.status.${tracking.status}`, "de")}</Text>
      {tracking.etaMinutes ? <Text style={styles.eta}>Ankunft in ca. {tracking.etaMinutes} Minuten</Text> : null}

      <View style={styles.steps}>
        {STEPS.map((step, index) => (
          <View key={step} style={styles.step}>
            <View style={[styles.dot, index <= currentStep && styles.dotActive]} />
            <Text style={[styles.stepLabel, index <= currentStep && styles.stepLabelActive]}>
              {t(`order.status.${step}`, "de")}
            </Text>
          </View>
        ))}
      </View>

      {tracking.courier ? (
        <View style={styles.courierCard}>
          <CourierBadge
            firstName={tracking.courier.firstName}
            photoUrl={tracking.courier.photoUrl}
            rating={tracking.courier.rating}
            ratingCount={tracking.courier.ratingCount}
            vehicle={tracking.courier.vehicle}
          />
          {/* Chat first: a courier on a bike can answer a tap but not always a
              call. A call goes through the platform's number, so neither side
              ever learns the other's. */}
          <Pressable
            style={styles.callButton}
            onPress={() => navigation.navigate("Chat", { orderId })}
          >
            <Text style={styles.callButtonText}>Mit dem Kurier chatten</Text>
          </Pressable>
          {tracking.status === "OUT_FOR_DELIVERY" || tracking.status === "AWAITING_COURIER" ? (
            <Pressable style={styles.secondaryCall} onPress={() => void startMaskedCall(orderId)}>
              <Text style={styles.secondaryCallText}>Kurier anrufen</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {tracking.requiredAge ? (
        <View style={styles.ageNotice}>
          <Text style={styles.ageText}>
            {tracking.ageVerifiedAt
              ? "Altersnachweis bestätigt."
              : `Halte deinen Ausweis bereit — diese Bestellung ist ab ${tracking.requiredAge}.`}
          </Text>
        </View>
      ) : null}

      {(tracking.status === "DELIVERED" || tracking.status === "SETTLED") ? (
        <Pressable
          style={styles.reviewButton}
          onPress={() =>
            navigation.navigate("Review", {
              orderId,
              courierName: tracking.courier?.firstName ?? null,
              courierPhotoUrl: tracking.courier?.photoUrl ?? null,
            })
          }
        >
          <Text style={styles.reviewText}>Bestellung bewerten</Text>
        </Pressable>
      ) : null}

      {(tracking.status === "DELIVERED" || tracking.status === "SETTLED") ? (
        <View style={{ flexDirection: "row", gap: 16 }}>
          <Pressable onPress={() => navigation.navigate("ReportIssue", { orderId })} accessibilityRole="button">
            <Text style={styles.reviewText}>Problem melden</Text>
          </Pressable>
          <Pressable onPress={() => navigation.navigate("Receipt", { orderId })} accessibilityRole="button">
            <Text style={styles.reviewText}>Rechnung</Text>
          </Pressable>
        </View>
      ) : null}

      {(tracking.status === "DELIVERED" || tracking.status === "SETTLED") && tracking.courier ? (
        <Pressable
          style={styles.tipButton}
          onPress={() =>
            navigation.navigate("Tip", {
              orderId,
              courierName: tracking.courier?.firstName ?? null,
            })
          }
        >
          <Text style={styles.tipText}>Trinkgeld geben</Text>
        </Pressable>
      ) : null}

      {tracking.cancellation.customerMayCancel ? (
        <Pressable style={styles.cancelButton} onPress={cancel}>
          <Text style={styles.cancelText}>Bestellung stornieren</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2.5), paddingBottom: theme.spacing(4) },
  centred: { flex: 1, alignItems: "center", justifyContent: "center" },
  reference: { ...theme.type.caption, color: theme.colors.textMuted, marginTop: theme.spacing(2) },
  status: { ...theme.type.h1, color: theme.colors.text, marginTop: 4 },
  eta: { ...theme.type.body, color: theme.colors.primary, marginTop: 4, fontWeight: "600" },
  steps: { marginTop: theme.spacing(3), gap: theme.spacing(2) },
  step: { flexDirection: "row", alignItems: "center", gap: theme.spacing(1.5) },
  dot: { width: 12, height: 12, borderRadius: 6, backgroundColor: theme.colors.border },
  dotActive: { backgroundColor: theme.colors.primary },
  stepLabel: { ...theme.type.body, color: theme.colors.textMuted },
  stepLabelActive: { color: theme.colors.text, fontWeight: "600" },
  courierCard: {
    marginTop: theme.spacing(3),
    padding: theme.spacing(2),
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surface,
  },
  courierName: { ...theme.type.h2, color: theme.colors.text },
  courierMeta: { ...theme.type.caption, color: theme.colors.textMuted, marginTop: 2 },
  callButton: {
    marginTop: theme.spacing(1.5),
    backgroundColor: theme.colors.primary,
    borderRadius: theme.radius.sm,
    paddingVertical: theme.spacing(1.25),
    alignItems: "center",
  },
  callButtonText: { color: "#FFFFFF", fontWeight: "600" },
  secondaryCall: { marginTop: 8, paddingVertical: 12, alignItems: "center" },
  secondaryCallText: { color: theme.colors.text, fontSize: 15, fontWeight: "600", textDecorationLine: "underline" },
  ageNotice: {
    marginTop: theme.spacing(2),
    padding: theme.spacing(1.5),
    borderRadius: theme.radius.md,
    backgroundColor: "#FDF3EE",
  },
  ageText: { ...theme.type.caption, color: theme.colors.text },
  reviewButton: {
    marginTop: theme.spacing(3),
    backgroundColor: theme.colors.primary,
    borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(2),
    alignItems: "center",
  },
  reviewText: { color: "#FFFFFF", fontWeight: "700", fontSize: 16 },
  tipButton: {
    marginTop: theme.spacing(1),
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(2),
    alignItems: "center",
  },
  tipText: { color: theme.colors.text, fontWeight: "600", fontSize: 16 },
  cancelButton: { marginTop: theme.spacing(3), alignItems: "center", paddingVertical: theme.spacing(2) },
  cancelText: { ...theme.type.body, color: theme.colors.danger },
});

/** Say where the money went — the card hold and the wallet are different places. */
function cancellationMessage(result: CancelResult): string {
  const parts: string[] = [];
  if (result.settlementPending) {
    return "Deine Bestellung wurde storniert. Die Erstattung wird gerade bearbeitet.";
  }
  if (result.charged > 0) parts.push(`Berechnet werden ${formatEur(result.charged)}.`);
  if (result.cardHoldReleased) parts.push("Die Reservierung auf deiner Karte wird freigegeben.");
  if (result.creditRestored && result.creditRestored > 0) {
    parts.push(`${formatEur(result.creditRestored)} Guthaben sind wieder in deinem Konto.`);
  }
  return parts.length > 0 ? parts.join(" ") : "Deine Bestellung wurde storniert.";
}
