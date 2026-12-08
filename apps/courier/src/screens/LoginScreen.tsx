import React, { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet, Alert, ActivityIndicator } from "react-native";
import { api, ApiError, saveSession } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";
import { registerForPush } from "../lib/push";

const theme = { bg: "#14201B", surface: "#1D2C26", text: "#F4F7F5", muted: "#93A39C", accent: "#3FBF8F" };

/**
 * Courier sign-in, with the way in for people who do not work here yet. The
 * password is the one set through the link sent after an application is
 * approved; the account works once ops has activated it after contract and
 * training.
 */
export function LoginScreen({ navigation }: ScreenProps<"Login">) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function signIn() {
    setBusy(true);
    try {
      const result = await api.login(email.trim(), password);
      await saveSession(result.accessToken, result.refreshToken, result.courier.id);
      // Offers expire in seconds: without push, a backgrounded app misses them.
      await registerForPush(true).catch(() => undefined);
      navigation.replace("Shift");
    } catch (e) {
      Alert.alert("Anmeldung fehlgeschlagen", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.container}>
      <Text style={styles.heading}>Anmelden</Text>
      <TextInput style={styles.input} value={email} onChangeText={setEmail} placeholder="E-Mail" placeholderTextColor={theme.muted}
        autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
      <TextInput style={styles.input} value={password} onChangeText={setPassword} placeholder="Passwort" placeholderTextColor={theme.muted}
        secureTextEntry autoComplete="password" />
      <Pressable style={styles.button} onPress={signIn} disabled={busy || !email || password.length < 8}>
        {busy ? <ActivityIndicator color="#0B1512" /> : <Text style={styles.buttonText}>Anmelden</Text>}
      </Pressable>
      <Pressable onPress={() => navigation.navigate("Apply")} style={{ alignItems: "center", padding: 16 }}>
        <Text style={styles.link}>Noch kein Kurier? Jetzt bewerben</Text>
      </Pressable>
    </View>
  );
}

export const formStyles = StyleSheet.create({
  input: {
    backgroundColor: theme.surface, color: theme.text, borderRadius: 12, padding: 16, fontSize: 16,
  },
});

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.bg, padding: 20, gap: 12, justifyContent: "center" },
  heading: { color: theme.text, fontSize: 26, fontWeight: "700", marginBottom: 8 },
  input: formStyles.input,
  button: { backgroundColor: theme.accent, borderRadius: 12, paddingVertical: 18, alignItems: "center" },
  buttonText: { color: "#0B1512", fontSize: 16, fontWeight: "700" },
  link: { color: theme.accent, fontSize: 15, fontWeight: "600" },
});
