import React, { useEffect, useState } from "react";
import { Text, ScrollView, ActivityIndicator, Share, Pressable } from "react-native";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * The same invoices as the receipt email, for customers without an email
 * address and anyone who lost it. Each seller's invoice is shown separately.
 */
export function ReceiptScreen({ route }: ScreenProps<"Receipt">) {
  const [receipt, setReceipt] = useState<{ subject: string; text: string } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void api.receipt(route.params.orderId).then(setReceipt).catch(() => setFailed(true));
  }, [route.params.orderId]);

  if (failed) return <Text style={[ui.muted, { padding: theme.spacing(2) }]}>Die Rechnung ist nach der Lieferung verfügbar.</Text>;
  if (!receipt) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  return (
    <ScrollView style={ui.container} contentContainerStyle={ui.content}>
      <Text style={theme.type.h2}>{receipt.subject}</Text>
      <Text style={[ui.body, { fontFamily: "monospace" }]} selectable>{receipt.text}</Text>
      <Pressable style={ui.secondary} onPress={() => Share.share({ title: receipt.subject, message: receipt.text })}>
        <Text style={ui.secondaryText}>Teilen oder speichern</Text>
      </Pressable>
    </ScrollView>
  );
}
