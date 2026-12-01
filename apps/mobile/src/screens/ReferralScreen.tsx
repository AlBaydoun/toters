import React, { useEffect, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet, ActivityIndicator, Alert, Share, ScrollView } from "react-native";
import { formatEur } from "@liefero/shared";
import { theme } from "../lib/theme";
import { api, ApiError, type ReferralOverview } from "../lib/api";

/**
 * Invite friends. The conditions are printed in full on the screen rather than
 * behind a "terms apply" link: a reward that arrives later than someone
 * expected feels like a broken promise, even when the rules were technically
 * there all along.
 */
export function ReferralScreen() {
  const [overview, setOverview] = useState<ReferralOverview | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api.referral().then(setOverview).catch(() => undefined);
  }, []);

  async function share() {
    if (!overview) return;
    await Share.share({
      message:
        `Probier Liefero aus: Mit meinem Code ${overview.code} bekommst du ${formatEur(overview.rewards.friendGets)} ` +
        `Guthaben nach deiner ersten Bestellung ab ${formatEur(overview.rewards.qualifyingOrderMinimum)}.`,
    });
  }

  async function apply() {
    setBusy(true);
    try {
      const result = await api.applyReferral(code);
      Alert.alert("Code eingelöst", `${formatEur(result.reward)} Guthaben gibt es nach: ${result.unlocksWith}.`);
      setCode("");
    } catch (e) {
      Alert.alert("Code nicht eingelöst", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  if (!overview) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <Text style={theme.type.h1}>
        {formatEur(overview.rewards.friendGets)} schenken, {formatEur(overview.rewards.youGet)} bekommen
      </Text>

      <View style={styles.codeBox}>
        <Text style={styles.code} selectable accessibilityLabel={`Dein Code: ${overview.code.split("").join(" ")}`}>
          {overview.code}
        </Text>
      </View>
      <Pressable style={styles.primary} onPress={share} accessibilityRole="button">
        <Text style={styles.primaryText}>Code teilen</Text>
      </Pressable>

      <Text style={styles.muted}>{overview.terms}</Text>

      <View style={styles.stats}>
        <Stat label="Eingeladen" value={String(overview.stats.invited)} />
        <Stat label="Ausstehend" value={String(overview.stats.pending)} />
        <Stat label="Verdient" value={formatEur(overview.stats.earned)} />
      </View>

      <Text style={theme.type.h2}>Selbst einen Code bekommen?</Text>
      <Text style={styles.muted}>Nur für neue Konten, vor der ersten Bestellung.</Text>
      <TextInput
        value={code}
        onChangeText={setCode}
        placeholder="Code eingeben"
        autoCapitalize="characters"
        autoCorrect={false}
        style={styles.input}
        accessibilityLabel="Empfehlungscode"
      />
      <Pressable style={styles.secondary} onPress={apply} disabled={busy || code.trim().length === 0}>
        {busy ? <ActivityIndicator /> : <Text style={styles.secondaryText}>Einlösen</Text>}
      </Pressable>
    </ScrollView>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.stat}>
      <Text style={theme.type.h2}>{value}</Text>
      <Text style={styles.muted}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2), gap: theme.spacing(2) },
  codeBox: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, paddingVertical: theme.spacing(3),
    alignItems: "center", borderWidth: 1, borderColor: theme.colors.border, borderStyle: "dashed",
  },
  code: { fontSize: 28, fontWeight: "700", letterSpacing: 4, color: theme.colors.text },
  stats: { flexDirection: "row", justifyContent: "space-between" },
  stat: { alignItems: "center", flex: 1 },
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
