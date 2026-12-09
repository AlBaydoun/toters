import React, { useCallback, useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, StyleSheet, ActivityIndicator, Alert, Share, TextInput, Switch } from "react-native";
import { formatEur } from "@liefero/shared";
import { theme } from "../lib/theme";
import { api, ApiError, type GroupOrder } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * A shared basket. Everyone adds their own items and pays their own share on
 * their own card, with their own wallet credit if they like; nobody pays the
 * host, and nobody's credit pays for anyone else. The screen says so in plain words,
 * because "who pays what" is the question every group order starts with.
 *
 * Opened with a group id (host, or after joining) or with nothing, which shows
 * the join-by-code form. Items are added from the store screen, which calls
 * setGroupItems with the participant's own list.
 */
export function GroupOrderScreen({ route, navigation }: ScreenProps<"GroupOrder">) {
  const [groupId, setGroupId] = useState<string | null>(route.params?.groupId ?? null);
  const [group, setGroup] = useState<GroupOrder | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [credit, setCredit] = useState(0);
  const [useCredit, setUseCredit] = useState(false);

  useEffect(() => {
    void api.wallet().then((w) => setCredit(w.balance)).catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    if (groupId) setGroup(await api.group(groupId));
  }, [groupId]);

  useEffect(() => {
    void load().catch(() => undefined);
    // Others are adding items at the same time; keep the basket current.
    const timer = setInterval(() => void load().catch(() => undefined), 5000);
    return () => clearInterval(timer);
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      const message = e instanceof ApiError ? e.message : "Bitte erneut versuchen.";
      Alert.alert("Nicht möglich", message);
    } finally {
      setBusy(false);
    }
  }

  if (!groupId) {
    return (
      <View style={[styles.container, styles.content]}>
        <Text style={theme.type.h2}>Einer Gruppenbestellung beitreten</Text>
        <TextInput
          value={code}
          onChangeText={setCode}
          placeholder="Code"
          autoCapitalize="characters"
          autoCorrect={false}
          style={styles.input}
        />
        <Pressable
          style={styles.primary}
          disabled={busy || !code.trim()}
          onPress={() =>
            run(async () => {
              const joined = await api.joinGroup(code);
              setGroupId(joined.id);
              setGroup(joined);
            })
          }
        >
          <Text style={styles.primaryText}>Beitreten</Text>
        </Pressable>
      </View>
    );
  }

  if (!group) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  const me = group.participants.find((p) => p.isYou);
  const confirmedCount = group.participants.filter((p) => p.isHost || p.status === "CONFIRMED").length;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={styles.muted}>
        Jede Person zahlt ihren eigenen Anteil mit der eigenen Karte. Die Liefergebühr wird nach Bestellwert aufgeteilt.
      </Text>

      {group.status === "OPEN" && group.joinCode && (
        <View style={styles.codeBox}>
          <Text style={styles.code}>{group.joinCode}</Text>
          <Pressable onPress={() => Share.share({ message: `Bestell mit! Code: ${group.joinCode}` })}>
            <Text style={styles.link}>Code teilen</Text>
          </Pressable>
        </View>
      )}

      {group.participants.map((p) => (
        <View key={p.id} style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.body}>{p.isYou ? "Du" : p.isHost ? "Gastgeber:in" : "Gast"}</Text>
            <Text style={styles.muted}>{statusLabel(p.status, p.isHost)}</Text>
          </View>
          <Text style={styles.muted}>{p.items.reduce((s, i) => s + i.quantity, 0)} Artikel</Text>
          {p.amountDue != null && <Text style={styles.body}>Anteil: {formatEur(p.amountDue)}</Text>}
          {p.creditReserved != null && p.creditReserved > 0 && (
            <Text style={styles.muted}>davon mit Guthaben: {formatEur(p.creditReserved)}</Text>
          )}
        </View>
      ))}

      {group.status === "OPEN" && (
        <Pressable style={styles.secondary} onPress={() => navigation.goBack()}>
          <Text style={styles.secondaryText}>Meine Artikel bearbeiten</Text>
        </Pressable>
      )}

      {group.isHost && group.status === "OPEN" && (
        <Pressable
          style={styles.primary}
          disabled={busy}
          onPress={() =>
            Alert.alert(
              "Warenkorb abschließen?",
              "Danach kann niemand mehr etwas ändern. Was passiert mit Artikeln von Gästen, die nicht bezahlen?",
              [
                { text: "Weglassen", onPress: () => void run(() => api.lockGroup(group.id, "DROP_ITEMS")) },
                { text: "Ich übernehme sie", onPress: () => void run(() => api.lockGroup(group.id, "HOST_COVERS")) },
                { text: "Zurück", style: "cancel" },
              ],
            )
          }
        >
          <Text style={styles.primaryText}>Warenkorb abschließen</Text>
        </Pressable>
      )}

      {credit > 0 && group.status === "LOCKED" && me && (group.isHost || me.status !== "CONFIRMED") && (
        <View style={[styles.card, styles.row]}>
          <View style={{ flex: 1 }}>
            <Text style={styles.body}>Mein Guthaben verwenden</Text>
            <Text style={styles.muted}>
              {formatEur(credit)} verfügbar. Es zählt nur für deinen eigenen Anteil; den Rest zahlt deine Karte.
            </Text>
          </View>
          <Switch value={useCredit} onValueChange={setUseCredit} />
        </View>
      )}

      {!group.isHost && group.status === "LOCKED" && me && me.status !== "CONFIRMED" && (
        <Pressable
          style={styles.primary}
          disabled={busy}
          onPress={() =>
            run(async () => {
              const result = await api.confirmGroupShare(group.id, me.status === "REQUIRES_ACTION", useCredit);
              if (result.requiresAction) Alert.alert("Bestätigung nötig", "Bitte bestätige die Zahlung bei deiner Bank.");
            })
          }
        >
          <Text style={styles.primaryText}>
            {me.amountDue != null ? `Meinen Anteil zahlen (${formatEur(me.amountDue)})` : "Meinen Anteil zahlen"}
          </Text>
        </Pressable>
      )}

      {group.isHost && group.status === "LOCKED" && (
        <>
          <Text style={styles.muted}>
            {confirmedCount} von {group.participants.length} haben bezahlt.
          </Text>
          <Pressable
            style={styles.primary}
            disabled={busy}
            onPress={() =>
              run(async () => {
                const placed = await api.placeGroup(group.id, useCredit);
                navigation.replace("Tracking", { orderId: placed.orderId });
              })
            }
          >
            <Text style={styles.primaryText}>Zahlungspflichtig bestellen</Text>
          </Pressable>
          <Pressable style={styles.secondary} disabled={busy} onPress={() => run(() => api.unlockGroup(group.id))}>
            <Text style={styles.secondaryText}>Wieder öffnen</Text>
          </Pressable>
        </>
      )}

      {group.status === "PLACED" && group.placedOrderId && (
        <Pressable style={styles.primary} onPress={() => navigation.replace("Tracking", { orderId: group.placedOrderId! })}>
          <Text style={styles.primaryText}>Bestellung verfolgen</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}

function statusLabel(status: GroupOrder["participants"][number]["status"], isHost: boolean): string {
  if (isHost) return "zahlt beim Bestellen";
  switch (status) {
    case "CONFIRMED": return "bezahlt";
    case "REQUIRES_ACTION": return "Bestätigung offen";
    default: return "noch nicht bezahlt";
  }
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2), gap: theme.spacing(1.5) },
  card: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, padding: theme.spacing(1.5),
    gap: theme.spacing(0.5), borderWidth: 1, borderColor: theme.colors.border,
  },
  row: { flexDirection: "row", justifyContent: "space-between" },
  codeBox: { alignItems: "center", gap: theme.spacing(1), paddingVertical: theme.spacing(2) },
  code: { fontSize: 26, fontWeight: "700", letterSpacing: 4, color: theme.colors.text },
  link: { ...theme.type.body, color: theme.colors.primary, fontWeight: "600" },
  body: { ...theme.type.body, color: theme.colors.text },
  muted: { ...theme.type.caption, color: theme.colors.textMuted },
  input: {
    borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius.sm,
    padding: theme.spacing(1.5), fontSize: 16, letterSpacing: 2,
  },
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
