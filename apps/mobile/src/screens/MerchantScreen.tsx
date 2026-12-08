import React, { useCallback, useEffect, useState } from "react";
import { View, Text, SectionList, Pressable, ActivityIndicator, Alert, Modal, ScrollView } from "react-native";
import { formatEur } from "@liefero/shared";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import { api, ApiError, type Cart, type MerchantDetail, type Product } from "../lib/api";
import type { ScreenProps } from "../lib/navigation";

/**
 * A store's menu. Shows what German law requires next to each product — the
 * Grundpreis (PAngV), allergens and additives (LMIV), the deposit, the age
 * limit — and the trader's identity (DSA Art. 30(7)), one tap away.
 */
export function MerchantScreen({ route, navigation }: ScreenProps<"Merchant">) {
  const [store, setStore] = useState<MerchantDetail | null>(null);
  const [cart, setCart] = useState<Cart | null>(null);
  const [choosing, setChoosing] = useState<Product | null>(null);
  const [showTrader, setShowTrader] = useState(false);

  const loadCart = useCallback(() => api.cart().then(setCart).catch(() => undefined), []);
  useEffect(() => {
    void api.merchant(route.params.slug).then((s) => {
      setStore(s);
      navigation.setOptions({ title: s.name });
    }).catch(() => Alert.alert("Geschäft nicht gefunden"));
    void loadCart();
  }, [route.params.slug, navigation, loadCart]);

  async function add(product: Product, optionIds: string[] = []) {
    try {
      setCart(await api.addToCart(product.id, 1, optionIds));
    } catch (e) {
      if (e instanceof ApiError && e.code === "MERCHANT_MISMATCH") {
        const details = e.details as { multiStoreEligible?: boolean; multiStoreFee?: number } | undefined;
        Alert.alert(
          "Anderes Geschäft im Warenkorb",
          details?.multiStoreEligible
            ? `Mit in dieselbe Lieferung legen? Die zweite Abholung kostet ${formatEur(details.multiStoreFee ?? 0)}.`
            : "Dein Warenkorb enthält Artikel aus einem anderen Geschäft.",
          details?.multiStoreEligible
            ? [
                { text: "Abbrechen", style: "cancel" },
                { text: "Mitliefern", onPress: () => void api.addToCart(product.id, 1, optionIds, true).then(setCart) },
              ]
            : [{ text: "OK" }],
        );
        return;
      }
      Alert.alert("Nicht möglich", e instanceof ApiError ? e.message : "Bitte erneut versuchen.");
    }
  }

  async function checkout() {
    const addresses = await api.addresses().catch(() => []);
    const address = addresses.find((a) => a.isDefault && a.serviceable) ?? addresses.find((a) => a.serviceable);
    if (!address) {
      navigation.navigate("AddressPicker");
      return;
    }
    navigation.navigate("Checkout", { addressId: address.id });
  }

  if (!store) return <ActivityIndicator style={{ marginTop: 48 }} color={theme.colors.primary} />;

  const count = cart?.items.reduce((s, i) => s + i.quantity, 0) ?? 0;

  return (
    <View style={ui.container}>
      <SectionList
        sections={store.categories.map((c) => ({ title: c.name, data: c.products }))}
        keyExtractor={(p) => p.id}
        contentContainerStyle={[ui.content, { paddingBottom: 120 }]}
        ListHeaderComponent={
          <View style={{ gap: theme.spacing(1) }}>
            <Text style={ui.muted}>
              ★ {store.rating.toFixed(1)} ({store.ratingCount}) · {store.isOpen ? "Geöffnet" : "Geschlossen"}
            </Text>
            {store.description ? <Text style={ui.body}>{store.description}</Text> : null}
            <Pressable onPress={() => setShowTrader(!showTrader)}><Text style={ui.link}>Anbieter-Informationen</Text></Pressable>
            {showTrader ? (
              <View style={ui.card}>
                <Text style={ui.body}>{store.trader.legalName}</Text>
                <Text style={ui.muted}>{store.trader.legalAddress}</Text>
                <Text style={ui.muted}>{store.trader.registrationNo} · USt-IdNr. {store.trader.vatId}</Text>
                <Text style={ui.muted}>{store.trader.contactEmail}</Text>
              </View>
            ) : null}
            <Pressable
              style={ui.secondary}
              onPress={async () => {
                const addresses = await api.addresses().catch(() => []);
                const a = addresses.find((x) => x.isDefault) ?? addresses[0];
                if (a) navigation.navigate("Search", { latitude: a.latitude, longitude: a.longitude, merchantId: store.id });
              }}
            >
              <Text style={ui.secondaryText}>In diesem Geschäft suchen</Text>
            </Pressable>
          </View>
        }
        renderSectionHeader={({ section }) => <Text style={[theme.type.h2, { marginTop: theme.spacing(1) }]}>{section.title}</Text>}
        renderItem={({ item }) => (
          <ProductRow
            product={item}
            onAdd={() => ((item.optionGroups?.length ?? 0) > 0 ? setChoosing(item) : void add(item))}
          />
        )}
      />

      {count > 0 ? (
        <Pressable style={[ui.primary, { position: "absolute", left: 16, right: 16, bottom: 24 }]} onPress={() => void checkout()}>
          <Text style={ui.primaryText}>{count} Artikel · {formatEur(cart!.subtotal)} · Zur Kasse</Text>
        </Pressable>
      ) : null}

      {choosing ? (
        <OptionPicker
          product={choosing}
          onCancel={() => setChoosing(null)}
          onConfirm={(ids) => { const p = choosing; setChoosing(null); void add(p, ids); }}
        />
      ) : null}
    </View>
  );
}

function ProductRow({ product, onAdd }: { product: Product; onAdd: () => void }) {
  // LMIV: food without complete allergen information cannot be sold.
  const sellable = product.inStock && product.allergenDataComplete;
  return (
    <View style={[ui.card, { marginTop: theme.spacing(1) }]}>
      <View style={ui.row}>
        <Text style={[ui.strong, { flex: 1 }]}>{product.name}</Text>
        <Text style={ui.body}>{formatEur(product.price)}</Text>
      </View>
      {product.unitPrice ? <Text style={ui.muted}>{product.unitPrice}</Text> : null}
      {product.description ? <Text style={ui.muted}>{product.description}</Text> : null}
      {product.allergens.length > 0 ? <Text style={ui.muted}>Allergene: {product.allergens.join(", ")}</Text> : null}
      {product.additives.length > 0 ? <Text style={ui.muted}>Zusatzstoffe: {product.additives.join(", ")}</Text> : null}
      {product.depositScheme !== "NONE" ? <Text style={ui.muted}>zzgl. Pfand</Text> : null}
      {product.minimumAge ? <Text style={ui.muted}>Ab {product.minimumAge} — Ausweis bei Übergabe</Text> : null}
      {sellable ? (
        <Pressable style={ui.secondary} onPress={onAdd} accessibilityRole="button" accessibilityLabel={`${product.name} hinzufügen`}>
          <Text style={ui.secondaryText}>Hinzufügen</Text>
        </Pressable>
      ) : (
        <Text style={ui.muted}>{product.inStock ? "Gerade nicht bestellbar" : "Ausverkauft"}</Text>
      )}
    </View>
  );
}

/** Choose options within the shop's own rules (at least / at most per group). */
function OptionPicker({ product, onCancel, onConfirm }: { product: Product; onCancel: () => void; onConfirm: (ids: string[]) => void }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const groups = product.optionGroups ?? [];
  const valid = groups.every((g) => {
    const n = g.options.filter((o) => chosen.includes(o.id)).length;
    return n >= g.minSelect && n <= g.maxSelect;
  });
  const extra = groups.flatMap((g) => g.options).filter((o) => chosen.includes(o.id)).reduce((s, o) => s + o.priceDelta, 0);

  function toggle(groupId: string, optionId: string) {
    const group = groups.find((g) => g.id === groupId)!;
    if (chosen.includes(optionId)) return setChosen(chosen.filter((id) => id !== optionId));
    const inGroup = group.options.map((o) => o.id);
    // A single-choice group swaps; a multi-choice group adds up to its limit.
    if (group.maxSelect === 1) return setChosen([...chosen.filter((id) => !inGroup.includes(id)), optionId]);
    if (chosen.filter((id) => inGroup.includes(id)).length < group.maxSelect) setChosen([...chosen, optionId]);
  }

  return (
    <Modal animationType="slide" transparent onRequestClose={onCancel}>
      <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.3)" }}>
        <ScrollView style={{ maxHeight: "80%", backgroundColor: theme.colors.background }} contentContainerStyle={ui.content}>
          <Text style={theme.type.h2}>{product.name}</Text>
          {groups.map((g) => (
            <View key={g.id} style={{ gap: theme.spacing(1) }}>
              <Text style={ui.strong}>
                {g.name} <Text style={ui.muted}>{g.minSelect > 0 ? `(mind. ${g.minSelect}` : "(optional"}{g.maxSelect > 1 ? `, bis ${g.maxSelect})` : ")"}</Text>
              </Text>
              <View style={ui.chips}>
                {g.options.map((o) => {
                  const on = chosen.includes(o.id);
                  return (
                    <Pressable key={o.id} style={[ui.chip, on && ui.chipOn]} onPress={() => toggle(g.id, o.id)}>
                      <Text style={[ui.chipText, on && ui.chipTextOn]}>{o.name}{o.priceDelta ? ` +${formatEur(o.priceDelta)}` : ""}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ))}
          <Pressable style={[ui.primary, !valid && { opacity: 0.5 }]} disabled={!valid} onPress={() => onConfirm(chosen)}>
            <Text style={ui.primaryText}>Hinzufügen · {formatEur(product.price + extra)}</Text>
          </Pressable>
          <Pressable style={ui.secondary} onPress={onCancel}><Text style={ui.secondaryText}>Abbrechen</Text></Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}
