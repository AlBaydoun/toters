import React, { useEffect, useState } from "react";
import { View, Text, ScrollView, Pressable, Alert, Switch } from "react-native";
import { formatEur } from "@liefero/shared";
import { ui } from "./ui";
import { theme } from "../lib/theme";
import { api, type RecommendationsResponse, type RecommendedItem } from "../lib/api";

/**
 * "Nochmal bestellen" and "Beliebt in deiner Nähe", each item with the reason
 * it is shown, and a "Warum sehe ich das?" link that states the main
 * parameters and offers the switch (DSA Art. 27, GDPR Art. 21).
 */
export function Recommendations({ latitude, longitude, onOpenStore }: {
  latitude: number;
  longitude: number;
  onOpenStore: (slug: string) => void;
}) {
  const [data, setData] = useState<RecommendationsResponse | null>(null);
  const [explaining, setExplaining] = useState(false);

  const load = () => api.recommendations(latitude, longitude).then(setData).catch(() => undefined);
  useEffect(() => { void load(); }, [latitude, longitude]);

  if (!data || (data.orderAgain.length === 0 && data.popularNearby.length === 0)) return null;

  async function toggle(on: boolean) {
    await api.setPersonalisedRecommendations(on);
    await load();
  }

  return (
    <View style={{ gap: theme.spacing(1), paddingVertical: theme.spacing(1) }}>
      {data.orderAgain.length > 0 ? <Strip title="Nochmal bestellen" items={data.orderAgain} onOpenStore={onOpenStore} /> : null}
      {data.popularNearby.length > 0 ? <Strip title="Beliebt in deiner Nähe" items={data.popularNearby} onOpenStore={onOpenStore} /> : null}
      <Pressable onPress={() => setExplaining(!explaining)} style={{ paddingHorizontal: theme.spacing(2) }}>
        <Text style={ui.muted}>Warum sehe ich das?</Text>
      </Pressable>
      {explaining ? (
        <View style={[ui.card, { marginHorizontal: theme.spacing(2) }]}>
          <Text style={ui.muted}>{data.mainParameters}</Text>
          <View style={ui.row}>
            <Text style={ui.body}>Aus meinen Bestellungen empfehlen</Text>
            <Switch value={data.personalised} onValueChange={(v) => void toggle(v).catch(() => Alert.alert("Nicht gespeichert"))} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function Strip({ title, items, onOpenStore }: { title: string; items: RecommendedItem[]; onOpenStore: (slug: string) => void }) {
  return (
    <View>
      <Text style={[theme.type.h2, { paddingHorizontal: theme.spacing(2) }]}>{title}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing(1), padding: theme.spacing(2) }}>
        {items.map((item) => (
          <Pressable
            key={`${item.merchant?.id}:${item.productId}`}
            style={[ui.card, { width: 160 }]}
            onPress={() => item.merchant && onOpenStore(item.merchant.slug)}
          >
            <Text style={ui.strong} numberOfLines={2}>{item.name}</Text>
            <Text style={ui.body}>{formatEur(item.price)}</Text>
            {item.merchant ? <Text style={ui.muted} numberOfLines={1}>{item.merchant.name}</Text> : null}
            <Text style={ui.muted} numberOfLines={2}>{item.reason}</Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}
