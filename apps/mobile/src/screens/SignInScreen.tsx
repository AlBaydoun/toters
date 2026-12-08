import React, { useState } from "react";
import { View, Text, TextInput, Pressable, ActivityIndicator, Alert, KeyboardAvoidingView, Platform } from "react-native";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, saveSession } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * Sign in with a one-time code, by phone or email. No password to forget or
 * leak; the account is created on first sign-in.
 */
export function SignInScreen({ navigation }: ScreenProps<"SignIn">) {
  const [destination, setDestination] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"ask" | "code">("ask");
  const [busy, setBusy] = useState(false);

  async function requestCode() {
    setBusy(true);
    try {
      await api.requestOtp(destination.trim());
      setStep("code");
    } catch (e) {
      Alert.alert("Code nicht gesendet", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  async function verify() {
    setBusy(true);
    try {
      const tokens = await api.verifyOtp(destination.trim(), code);
      await saveSession(tokens.accessToken, tokens.refreshToken);
      navigation.replace("Discover");
    } catch (e) {
      Alert.alert("Anmeldung fehlgeschlagen", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  const isEmail = destination.includes("@");

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={[ui.container, { justifyContent: "center" }]}>
      <View style={ui.content}>
        <Text style={theme.type.h1}>Willkommen bei Liefero</Text>
        {step === "ask" ? (
          <>
            <Text style={ui.muted}>Handynummer oder E-Mail — wir schicken dir einen Code.</Text>
            <TextInput
              value={destination}
              onChangeText={setDestination}
              placeholder="0171 1234567 oder name@beispiel.de"
              autoCapitalize="none"
              autoComplete={isEmail ? "email" : "tel"}
              keyboardType={isEmail ? "email-address" : "default"}
              style={ui.input}
            />
            <Pressable style={[ui.primary, (busy || destination.trim().length < 6) && { opacity: 0.5 }]}
              disabled={busy || destination.trim().length < 6} onPress={requestCode}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={ui.primaryText}>Code senden</Text>}
            </Pressable>
          </>
        ) : (
          <>
            <Text style={ui.muted}>Wir haben einen 6-stelligen Code an {destination} geschickt.</Text>
            <TextInput
              value={code}
              onChangeText={(v) => setCode(v.replace(/\D/g, "").slice(0, 6))}
              placeholder="123456"
              keyboardType="number-pad"
              autoComplete="one-time-code"
              textContentType="oneTimeCode"
              style={[ui.input, { fontSize: 24, letterSpacing: 6, textAlign: "center" }]}
            />
            <Pressable style={[ui.primary, (busy || code.length !== 6) && { opacity: 0.5 }]} disabled={busy || code.length !== 6} onPress={verify}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={ui.primaryText}>Anmelden</Text>}
            </Pressable>
            <Pressable onPress={() => setStep("ask")}><Text style={ui.link}>Andere Nummer oder E-Mail</Text></Pressable>
          </>
        )}
        <Text style={ui.muted}>
          Mit der Anmeldung gelten unsere AGB. Wie wir deine Daten verarbeiten, steht in der Datenschutzerklärung.
        </Text>
      </View>
    </KeyboardAvoidingView>
  );
}
