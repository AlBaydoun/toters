import React, { useCallback, useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, ActivityIndicator, Alert } from "react-native";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, type SavedPaymentMethod } from "../lib/api";

const LABELS: Record<string, string> = {
  CARD: "Karte", SEPA_DIRECT_DEBIT: "Lastschrift", PAYPAL: "PayPal", KLARNA: "Klarna",
  APPLE_PAY: "Apple Pay", GOOGLE_PAY: "Google Pay", CASH_ON_DELIVERY: "Bar bei Lieferung",
};

/**
 * Saved payment methods: choose the default, remove one. Removing tells the
 * customer what moved with it — Plus renews on the new default, and recurring
 * orders pause if no card is left — rather than letting a renewal fail later.
 */
export function PaymentMethodsScreen() {
  const [methods, setMethods] = useState<SavedPaymentMethod[] | null>(null);
  const load = useCallback(async () => setMethods(await api.paymentMethods()), []);
  useEffect(() => { void load().catch(() => setMethods([])); }, [load]);

  function remove(method: SavedPaymentMethod) {
    Alert.alert("Zahlungsart entfernen?", `${describe(method)} wird nicht mehr belastet.`, [
      { text: "Abbrechen", style: "cancel" },
      {
        text: "Entfernen",
        style: "destructive",
        onPress: async () => {
          try {
            const result = await api.removePaymentMethod(method.id);
            const notes = [
              result.subscriptionMovedTo ? "Plus wird ab jetzt über deine neue Standard-Zahlungsart abgerechnet." : null,
              result.pausedRecurring > 0 ? `${result.pausedRecurring} Dauerauftrag/-aufträge pausiert, bis du eine Zahlungsart hinzufügst.` : null,
            ].filter(Boolean);
            if (notes.length > 0) Alert.alert("Entfernt", notes.join("\n\n"));
            await load();
          } catch (e) {
            Alert.alert("Nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
          }
        },
      },
    ]);
  }

  if (!methods) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  return (
    <ScrollView style={ui.container} contentContainerStyle={ui.content}>
      {methods.length === 0 ? <Text style={ui.muted}>Noch keine Zahlungsart gespeichert.</Text> : null}
      {methods.map((m) => (
        <View key={m.id} style={ui.card}>
          <View style={ui.row}>
            <Text style={ui.strong}>{describe(m)}</Text>
            {m.isDefault ? <Text style={ui.muted}>Standard</Text> : null}
          </View>
          {m.expiryMonth && m.expiryYear ? (
            <Text style={ui.muted}>Gültig bis {String(m.expiryMonth).padStart(2, "0")}/{m.expiryYear}</Text>
          ) : null}
          <View style={[ui.row, { justifyContent: "flex-start", gap: theme.spacing(2), marginTop: theme.spacing(1) }]}>
            {!m.isDefault ? (
              <Pressable onPress={() => void api.makeDefaultPaymentMethod(m.id).then(load)} accessibilityRole="button">
                <Text style={ui.link}>Als Standard</Text>
              </Pressable>
            ) : null}
            <Pressable onPress={() => remove(m)} accessibilityRole="button">
              <Text style={ui.danger}>Entfernen</Text>
            </Pressable>
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

function describe(m: SavedPaymentMethod) {
  const label = LABELS[m.type] ?? m.type;
  return m.last4 ? `${m.brand ? m.brand.toUpperCase() : label} •••• ${m.last4}` : label;
}
