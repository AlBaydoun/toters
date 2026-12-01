import React, { useCallback, useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, StyleSheet, ActivityIndicator, Alert } from "react-native";
import { formatEur } from "@liefero/shared";
import { theme } from "../lib/theme";
import { api, ApiError, type RecurringOrder } from "../lib/api";

const WEEKDAYS = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"];

/**
 * Repeat orders. Every control a customer needs to stay in charge is one tap
 * away: skip the next one, pause, change the price limit, stop. A schedule that
 * is hard to stop is a schedule people are afraid to start.
 */
export function RecurringScreen() {
  const [rows, setRows] = useState<RecurringOrder[] | null>(null);

  const load = useCallback(async () => setRows(await api.recurring()), []);
  useEffect(() => { void load().catch(() => setRows([])); }, [load]);

  async function act(fn: () => Promise<unknown>, done?: string) {
    try {
      await fn();
      if (done) Alert.alert(done);
      await load();
    } catch (e) {
      Alert.alert("Nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    }
  }

  if (!rows) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  if (rows.length === 0) {
    return (
      <View style={[styles.container, styles.content]}>
        <Text style={theme.type.h2}>Noch keine Daueraufträge</Text>
        <Text style={styles.muted}>
          Bestell etwas und tippe danach auf „Regelmäßig bestellen“, um es jede Woche liefern zu lassen.
        </Text>
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      {rows.map((r) => (
        <View key={r.id} style={styles.card}>
          <Text style={theme.type.h2}>{r.merchantName}</Text>
          <Text style={styles.body}>
            {r.frequency === "WEEKLY" ? "Jeden" : "Jeden zweiten"} {WEEKDAYS[r.weekday]} um {r.localTime} Uhr
          </Text>
          <Text style={styles.muted}>
            Höchstens {formatEur(r.priceCeiling)} ohne Rückfrage. Kostet es mehr, fragen wir dich vorher.
          </Text>
          {r.status === "PAUSED" ? (
            <Text style={styles.warning}>Pausiert</Text>
          ) : r.nextRunAt ? (
            <Text style={styles.body}>
              {r.skipNext ? "Nächste wird übersprungen · danach " : "Nächste: "}
              {new Date(r.nextRunAt).toLocaleString("de-DE", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
            </Text>
          ) : null}

          <View style={styles.actions}>
            {r.status === "ACTIVE" && (
              <Action
                label={r.skipNext ? "Doch liefern" : "Nächste überspringen"}
                onPress={() => act(() => api.updateRecurring(r.id, { skipNext: !r.skipNext }))}
              />
            )}
            <Action
              label={r.status === "ACTIVE" ? "Pausieren" : "Fortsetzen"}
              onPress={() => act(() => api.updateRecurring(r.id, { status: r.status === "ACTIVE" ? "PAUSED" : "ACTIVE" }))}
            />
            <Action label="Jetzt bestellen" onPress={() => act(() => api.runRecurringNow(r.id), "Bestellung aufgegeben")} />
            <Action
              label="Beenden"
              danger
              onPress={() =>
                Alert.alert("Dauerauftrag beenden?", "Es wird nichts mehr automatisch bestellt.", [
                  { text: "Zurück", style: "cancel" },
                  { text: "Beenden", style: "destructive", onPress: () => void act(() => api.deleteRecurring(r.id)) },
                ])
              }
            />
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

function Action({ label, onPress, danger }: { label: string; onPress: () => void; danger?: boolean }) {
  return (
    <Pressable style={styles.action} onPress={onPress} accessibilityRole="button">
      <Text style={[styles.actionText, danger && { color: theme.colors.danger }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2), gap: theme.spacing(2) },
  card: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, padding: theme.spacing(2),
    gap: theme.spacing(0.75), borderWidth: 1, borderColor: theme.colors.border,
  },
  body: { ...theme.type.body, color: theme.colors.text },
  muted: { ...theme.type.caption, color: theme.colors.textMuted },
  warning: { ...theme.type.body, color: theme.colors.danger, fontWeight: "600" },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing(1), marginTop: theme.spacing(1) },
  action: {
    borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius.sm,
    paddingVertical: theme.spacing(1), paddingHorizontal: theme.spacing(1.5), backgroundColor: theme.colors.background,
  },
  actionText: { ...theme.type.caption, color: theme.colors.text, fontWeight: "600" },
});
