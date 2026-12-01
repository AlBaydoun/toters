import React, { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, FlatList, Pressable, ActivityIndicator, Alert } from "react-native";
import { formatEur } from "@liefero/shared";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, type SearchResponse } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * Search products across every store that delivers here, or within one store.
 * Typing "kase" finds "Käse": the server folds umlauts both ways.
 */
export function SearchScreen({ route, navigation }: ScreenProps<"Search">) {
  const { latitude, longitude, merchantId } = route.params;
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResponse["results"]>([]);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults([]);
      return;
    }
    // Debounced, and only the newest answer is shown: a slow reply to "ka"
    // must not overwrite the reply to "kaese".
    const ticket = ++latest.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const response = await api.search(latitude, longitude, q, merchantId);
        if (ticket === latest.current) setResults(response.results);
      } catch {
        if (ticket === latest.current) setResults([]);
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [query, latitude, longitude, merchantId]);

  async function add(productId: string) {
    try {
      await api.addToCart(productId, 1);
      Alert.alert("Im Warenkorb");
    } catch (e) {
      if (e instanceof ApiError && e.code === "MERCHANT_MISMATCH") {
        const details = e.details as { multiStoreEligible?: boolean; multiStoreFee?: number } | undefined;
        if (details?.multiStoreEligible) {
          Alert.alert(
            "Anderes Geschäft",
            `Mit in dieselbe Lieferung legen? Das kostet ${formatEur(details.multiStoreFee ?? 0)} extra für die zweite Abholung.`,
            [
              { text: "Abbrechen", style: "cancel" },
              { text: "Ja, mitliefern", onPress: () => void api.addToCart(productId, 1, [], true).catch(() => undefined) },
            ],
          );
          return;
        }
      }
      Alert.alert("Nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    }
  }

  return (
    <View style={ui.container}>
      <View style={{ padding: theme.spacing(2) }}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={merchantId ? "In diesem Geschäft suchen" : "Produkte suchen"}
          autoFocus
          returnKeyType="search"
          style={ui.input}
          accessibilityLabel="Suche"
        />
      </View>
      {loading ? <ActivityIndicator color={theme.colors.primary} /> : null}
      <FlatList
        data={results}
        keyExtractor={(r) => r.productId}
        contentContainerStyle={ui.content}
        ListEmptyComponent={
          query.trim().length >= 2 && !loading ? <Text style={ui.muted}>Nichts gefunden.</Text> : null
        }
        renderItem={({ item }) => (
          <View style={ui.card}>
            <View style={ui.row}>
              <Text style={[ui.strong, { flex: 1 }]}>{item.name}</Text>
              <Text style={ui.body}>{formatEur(item.price)}</Text>
            </View>
            {item.merchant && !merchantId ? (
              <Pressable onPress={() => navigation.navigate("Merchant", { slug: item.merchant!.slug })}>
                <Text style={ui.muted}>{item.merchant.name} · {item.distanceKm.toString().replace(".", ",")} km</Text>
              </Pressable>
            ) : null}
            {item.minimumAge ? <Text style={ui.muted}>Ab {item.minimumAge} — Ausweis bei Übergabe</Text> : null}
            {item.sellable ? (
              <Pressable style={ui.secondary} onPress={() => add(item.productId)} accessibilityRole="button">
                <Text style={ui.secondaryText}>In den Warenkorb</Text>
              </Pressable>
            ) : (
              // LMIV: without complete allergen data this cannot be sold.
              <Text style={ui.muted}>Gerade nicht bestellbar (Allergenangaben fehlen)</Text>
            )}
          </View>
        )}
      />
    </View>
  );
}
