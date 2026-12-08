import React, { useCallback, useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, TextInput, ActivityIndicator, Alert } from "react-native";
import * as Location from "expo-location";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, type Address } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * Delivery addresses: pick one, or add one. A new address is placed on the map
 * by the phone's own geocoder, then checked against our delivery zones — an
 * address we cannot deliver to yet is saved anyway (it tells us where to
 * expand) but cannot be ordered to, and the screen says so.
 */
export function AddressPickerScreen({ navigation }: ScreenProps<"AddressPicker">) {
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ street: "", houseNumber: "", postalCode: "", city: "", floor: "", entryCode: "", deliveryNote: "" });
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.addresses().then(setAddresses).catch(() => setAddresses([])), []);
  useEffect(() => { void load(); }, [load]);

  function choose(a: Address) {
    if (!a.serviceable) {
      navigation.navigate("Waitlist");
      return;
    }
    navigation.navigate("Checkout", { addressId: a.id });
  }

  async function save() {
    setBusy(true);
    try {
      const query = `${form.street} ${form.houseNumber}, ${form.postalCode} ${form.city}, Deutschland`;
      const [hit] = await Location.geocodeAsync(query);
      if (!hit) {
        Alert.alert("Adresse nicht gefunden", "Bitte prüfe Straße, Hausnummer und PLZ.");
        return;
      }
      const created = await api.createAddress({
        label: null,
        street: form.street.trim(),
        houseNumber: form.houseNumber.trim(),
        postalCode: form.postalCode.trim(),
        city: form.city.trim(),
        floor: form.floor.trim() || null,
        entryCode: form.entryCode.trim() || null,
        deliveryNote: form.deliveryNote.trim() || null,
        latitude: hit.latitude,
        longitude: hit.longitude,
        isDefault: true,
      });
      setAdding(false);
      await load();
      choose(created);
    } catch (e) {
      Alert.alert("Nicht gespeichert", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  if (!addresses) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;
  const set = (k: keyof typeof form) => (v: string) => setForm({ ...form, [k]: v });

  return (
    <ScrollView style={ui.container} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled">
      {addresses.map((a) => (
        <Pressable key={a.id} style={ui.card} onPress={() => choose(a)}>
          <Text style={ui.strong}>{a.street} {a.houseNumber}</Text>
          <Text style={ui.muted}>{a.postalCode} {a.city}{a.isDefault ? " · Standard" : ""}</Text>
          {!a.serviceable ? <Text style={ui.danger}>Hier liefern wir noch nicht</Text> : null}
        </Pressable>
      ))}

      {adding ? (
        <View style={{ gap: theme.spacing(1) }}>
          <View style={ui.row}>
            <TextInput style={[ui.input, { flex: 3 }]} placeholder="Straße" value={form.street} onChangeText={set("street")} autoComplete="street-address" />
            <TextInput style={[ui.input, { flex: 1 }]} placeholder="Nr." value={form.houseNumber} onChangeText={set("houseNumber")} />
          </View>
          <View style={ui.row}>
            <TextInput style={[ui.input, { flex: 1 }]} placeholder="PLZ" value={form.postalCode} onChangeText={set("postalCode")} keyboardType="number-pad" maxLength={5} autoComplete="postal-code" />
            <TextInput style={[ui.input, { flex: 2 }]} placeholder="Ort" value={form.city} onChangeText={set("city")} />
          </View>
          <View style={ui.row}>
            <TextInput style={[ui.input, { flex: 1 }]} placeholder="Etage (optional)" value={form.floor} onChangeText={set("floor")} />
            <TextInput style={[ui.input, { flex: 1 }]} placeholder="Türcode (optional)" value={form.entryCode} onChangeText={set("entryCode")} />
          </View>
          <TextInput style={ui.input} placeholder="Hinweis für den Kurier (optional)" value={form.deliveryNote} onChangeText={set("deliveryNote")} maxLength={300} />
          <Pressable
            style={[ui.primary, (busy || !form.street || !form.houseNumber || form.postalCode.length !== 5 || !form.city) && { opacity: 0.5 }]}
            disabled={busy || !form.street || !form.houseNumber || form.postalCode.length !== 5 || !form.city}
            onPress={save}
          >
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={ui.primaryText}>Speichern</Text>}
          </Pressable>
        </View>
      ) : (
        <Pressable style={ui.secondary} onPress={() => setAdding(true)}>
          <Text style={ui.secondaryText}>Neue Adresse</Text>
        </Pressable>
      )}
    </ScrollView>
  );
}
