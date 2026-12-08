import React, { useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, TextInput, ActivityIndicator, Alert, Image } from "react-native";
import * as ImagePicker from "expo-image-picker";
import { formatEur } from "@liefero/shared";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, uploadImage, type IssueKind, type Tracking } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

const KINDS: { key: IssueKind; label: string; items: boolean }[] = [
  { key: "MISSING_ITEM", label: "Etwas fehlt", items: true },
  { key: "WRONG_ITEM", label: "Falscher Artikel", items: true },
  { key: "DAMAGED_ITEM", label: "Beschädigt", items: true },
  { key: "QUALITY", label: "Qualität", items: false },
  { key: "LATE", label: "Zu spät", items: false },
  { key: "OTHER", label: "Etwas anderes", items: false },
];

/**
 * Report a problem with a delivered order. The customer picks the remedy, and
 * both options are shown with equal weight: under German law money back is
 * their right, so credit is offered beside it, never instead of it.
 */
export function ReportIssueScreen({ route, navigation }: ScreenProps<"ReportIssue">) {
  const { orderId } = route.params;
  const [order, setOrder] = useState<Tracking | null>(null);
  const [kind, setKind] = useState<IssueKind>("MISSING_ITEM");
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [remedy, setRemedy] = useState<"REFUND_TO_PAYMENT" | "CREDIT" | null>(null);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [photos, setPhotos] = useState<{ mediaId: string; uri: string }[]>([]);
  const [uploading, setUploading] = useState(false);

  useEffect(() => { void api.tracking(orderId).then(setOrder).catch(() => undefined); }, [orderId]);

  const needsItems = KINDS.find((k) => k.key === kind)!.items;
  const claimed = Object.entries(chosen).filter(([, q]) => q > 0);
  const estimate = (order?.lines ?? []).reduce((sum, line) => {
    const q = chosen[line.id] ?? 0;
    return sum + (q >= line.quantity ? line.lineTotal : Math.round((line.lineTotal * q) / line.quantity));
  }, 0);

  /**
   * A photo of the damage. Uploaded through the same pipeline as chat photos:
   * location and camera metadata are stripped on the server before storage,
   * and the photo is deleted after 90 days.
   */
  async function addPhoto(source: "camera" | "library") {
    const permission = source === "camera"
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) return;
    const picked = source === "camera"
      ? await ImagePicker.launchCameraAsync({ quality: 0.6, mediaTypes: ImagePicker.MediaTypeOptions.Images })
      : await ImagePicker.launchImageLibraryAsync({ quality: 0.6, mediaTypes: ImagePicker.MediaTypeOptions.Images });
    const asset = picked.canceled ? null : picked.assets[0];
    if (!asset) return;
    setUploading(true);
    try {
      const uploaded = await uploadImage(asset.uri, asset.mimeType ?? "image/jpeg");
      setPhotos((current) => [...current, { mediaId: uploaded.mediaId, uri: asset.uri }]);
    } catch (e) {
      Alert.alert("Foto nicht hochgeladen", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setUploading(false);
    }
  }

  async function submit() {
    if (!remedy) return;
    setBusy(true);
    try {
      const result = await api.reportIssue(orderId, {
        kind,
        remedy,
        items: needsItems ? claimed.map(([orderItemId, quantity]) => ({ orderItemId, quantity })) : [],
        description: description.trim() || undefined,
        photoMediaIds: photos.map((p) => p.mediaId),
      });
      Alert.alert(
        result.status === "RESOLVED" ? "Erledigt" : "Danke für deine Meldung",
        result.status === "RESOLVED"
          ? `${formatEur(result.refunded ?? 0)} ${remedy === "CREDIT" ? "sind in deinem Guthaben" : "gehen zurück auf dein Zahlungsmittel"}.`
          : `Wir melden uns spätestens am ${new Date(result.respondBy!).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })}.`,
      );
      navigation.goBack();
    } catch (e) {
      Alert.alert("Meldung nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  if (!order) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  return (
    <ScrollView style={ui.container} contentContainerStyle={ui.content}>
      <Text style={theme.type.h2}>Was war los?</Text>
      <View style={ui.chips}>
        {KINDS.map((k) => (
          <Pressable key={k.key} style={[ui.chip, kind === k.key && ui.chipOn]} onPress={() => setKind(k.key)}>
            <Text style={[ui.chipText, kind === k.key && ui.chipTextOn]}>{k.label}</Text>
          </Pressable>
        ))}
      </View>

      {needsItems ? (
        <>
          <Text style={theme.type.h2}>Welche Artikel?</Text>
          {order.lines.map((line) => {
            const q = chosen[line.id] ?? 0;
            return (
              <View key={line.id} style={[ui.card, ui.row]}>
                <Text style={[ui.body, { flex: 1 }]}>{line.quantity}× {line.name}</Text>
                <Pressable onPress={() => setChosen({ ...chosen, [line.id]: Math.max(0, q - 1) })} accessibilityLabel="weniger">
                  <Text style={ui.link}>−</Text>
                </Pressable>
                <Text style={ui.strong}>{q}</Text>
                <Pressable onPress={() => setChosen({ ...chosen, [line.id]: Math.min(line.quantity, q + 1) })} accessibilityLabel="mehr">
                  <Text style={ui.link}>+</Text>
                </Pressable>
              </View>
            );
          })}
          {estimate > 0 ? <Text style={ui.muted}>Wert der Artikel: {formatEur(estimate)}</Text> : null}
        </>
      ) : null}

      <TextInput
        value={description}
        onChangeText={setDescription}
        placeholder="Beschreibe kurz, was passiert ist (optional)"
        multiline
        maxLength={1000}
        style={[ui.input, { minHeight: 80 }]}
      />

      <View style={ui.row}>
        <Text style={ui.body}>Fotos (optional)</Text>
        {photos.length < 5 ? (
          <View style={[ui.row, { gap: theme.spacing(2) }]}>
            <Pressable onPress={() => void addPhoto("camera")} disabled={uploading}><Text style={ui.link}>Kamera</Text></Pressable>
            <Pressable onPress={() => void addPhoto("library")} disabled={uploading}><Text style={ui.link}>Galerie</Text></Pressable>
          </View>
        ) : null}
      </View>
      {uploading ? <ActivityIndicator color={theme.colors.primary} /> : null}
      {photos.length > 0 ? (
        <View style={ui.chips}>
          {photos.map((p) => (
            <Pressable key={p.mediaId} onPress={() => setPhotos(photos.filter((x) => x.mediaId !== p.mediaId))} accessibilityLabel="Foto entfernen">
              <Image source={{ uri: p.uri }} style={{ width: 72, height: 72, borderRadius: theme.radius.sm }} />
            </Pressable>
          ))}
        </View>
      ) : null}

      <Text style={theme.type.h2}>Wie möchtest du dein Geld?</Text>
      {(["REFUND_TO_PAYMENT", "CREDIT"] as const).map((r) => (
        <Pressable
          key={r}
          style={[ui.card, remedy === r && { borderColor: theme.colors.primary, borderWidth: 2 }]}
          onPress={() => setRemedy(r)}
          accessibilityRole="radio"
          accessibilityState={{ selected: remedy === r }}
        >
          <Text style={ui.strong}>{r === "REFUND_TO_PAYMENT" ? "Zurück auf mein Zahlungsmittel" : "Als Guthaben"}</Text>
          <Text style={ui.muted}>
            {r === "REFUND_TO_PAYMENT" ? "Dauert je nach Bank einige Tage." : "Sofort verfügbar für deine nächste Bestellung."}
          </Text>
        </Pressable>
      ))}

      <Pressable
        style={[ui.primary, (busy || !remedy || (needsItems && claimed.length === 0)) && { opacity: 0.5 }]}
        disabled={busy || uploading || !remedy || (needsItems && claimed.length === 0)}
        onPress={submit}
      >
        <Text style={ui.primaryText}>Meldung senden</Text>
      </Pressable>
      <Text style={ui.muted}>
        In der App kannst du Probleme bis 48 Stunden nach der Lieferung melden. Deine gesetzlichen Rechte bleiben davon unberührt.
      </Text>
    </ScrollView>
  );
}
