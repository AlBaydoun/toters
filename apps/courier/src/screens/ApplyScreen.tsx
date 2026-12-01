import React, { useState } from "react";
import { Text, TextInput, Pressable, StyleSheet, Alert, ScrollView, Switch, View } from "react-native";
import { api, ApiError } from "../lib/api";
import { formStyles } from "./LoginScreen";
import type { ScreenProps } from "../lib/navigation";

const theme = { bg: "#14201B", text: "#F4F7F5", muted: "#93A39C", accent: "#3FBF8F" };
const VEHICLES = [
  { key: "E_BIKE", label: "E-Bike" }, { key: "BICYCLE", label: "Fahrrad" },
  { key: "E_SCOOTER", label: "E-Roller" }, { key: "CAR", label: "Auto" },
] as const;

/**
 * Apply to deliver. Couriers are employed — paid by the hour, with the
 * guaranteed minimum shown in the app — so this is a job application and asks
 * only what hiring needs. Documents are checked when the contract is signed,
 * not uploaded here.
 */
export function ApplyScreen({ navigation }: ScreenProps<"Apply">) {
  const [form, setForm] = useState({
    firstName: "", lastName: "", email: "", phone: "", citySlug: "leipzig", dateOfBirth: "", hoursPerWeek: "20",
  });
  const [vehicle, setVehicle] = useState<(typeof VEHICLES)[number]["key"]>("E_BIKE");
  const [rightToWork, setRightToWork] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (value: string) => setForm({ ...form, [key]: value });

  async function submit() {
    setBusy(true);
    try {
      const result = await api.apply({
        ...form,
        vehicle,
        hoursPerWeek: Number(form.hoursPerWeek),
        rightToWork: true,
      });
      Alert.alert("Bewerbung gesendet", result.message);
      navigation.goBack();
    } catch (e) {
      Alert.alert("Bewerbung nicht gesendet", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  const field = (key: keyof typeof form, placeholder: string, extra: object = {}) => (
    <TextInput style={formStyles.input} value={form[key]} onChangeText={set(key)} placeholder={placeholder}
      placeholderTextColor={theme.muted} {...extra} />
  );

  return (
    <ScrollView style={{ backgroundColor: theme.bg }} contentContainerStyle={styles.content}>
      <Text style={styles.heading}>Als Kurier bewerben</Text>
      <Text style={styles.muted}>Fest angestellt, mit Stundenlohn und Mindestlohngarantie. Du wählst deine Schichten.</Text>
      {field("firstName", "Vorname", { autoComplete: "given-name" })}
      {field("lastName", "Nachname", { autoComplete: "family-name" })}
      {field("email", "E-Mail", { autoCapitalize: "none", keyboardType: "email-address" })}
      {field("phone", "Telefon", { keyboardType: "phone-pad" })}
      {field("dateOfBirth", "Geburtsdatum (JJJJ-MM-TT)")}
      {field("hoursPerWeek", "Stunden pro Woche", { keyboardType: "number-pad" })}
      <View style={styles.chips}>
        {VEHICLES.map((v) => (
          <Pressable key={v.key} onPress={() => setVehicle(v.key)} style={[styles.chip, vehicle === v.key && styles.chipOn]}>
            <Text style={[styles.chipText, vehicle === v.key && { color: "#0B1512" }]}>{v.label}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.consent}>
        <Switch value={rightToWork} onValueChange={setRightToWork} />
        <Text style={[styles.muted, { flex: 1 }]}>Ich darf in Deutschland arbeiten. Nachweise lege ich bei Vertragsunterschrift vor.</Text>
      </View>
      <Pressable style={[styles.button, (!rightToWork || busy) && { opacity: 0.5 }]} disabled={!rightToWork || busy} onPress={submit}>
        <Text style={styles.buttonText}>Bewerbung senden</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, gap: 12 },
  heading: { color: theme.text, fontSize: 24, fontWeight: "700" },
  muted: { color: theme.muted, fontSize: 14 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1, borderColor: theme.muted, borderRadius: 999, paddingVertical: 8, paddingHorizontal: 14 },
  chipOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  chipText: { color: theme.text, fontWeight: "600" },
  consent: { flexDirection: "row", gap: 12, alignItems: "center" },
  button: { backgroundColor: theme.accent, borderRadius: 12, paddingVertical: 18, alignItems: "center" },
  buttonText: { color: "#0B1512", fontSize: 16, fontWeight: "700" },
});
