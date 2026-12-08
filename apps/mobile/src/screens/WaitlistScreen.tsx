import React from "react";
import { View, Text, Pressable } from "react-native";
import { ui } from "../components/ui";
import { theme } from "../lib/theme";
import type { ScreenProps } from "../lib/navigation";

/**
 * Outside our delivery area. Said plainly, with the one useful next step.
 *
 * Deliberately no "tell me when you launch" signup here: that is a promotional
 * email list, which in Germany needs double opt-in and its own consent record.
 * Saved out-of-zone addresses already tell us where demand is.
 */
export function WaitlistScreen({ navigation }: ScreenProps<"Waitlist">) {
  return (
    <View style={[ui.container, ui.content, { justifyContent: "center" }]}>
      <Text style={theme.type.h1}>Hier sind wir noch nicht</Text>
      <Text style={ui.body}>
        Wir liefern noch nicht an diese Adresse. Wir merken uns, wo gefragt wird — so entscheiden wir, wohin wir als
        Nächstes kommen.
      </Text>
      <Pressable style={ui.primary} onPress={() => navigation.navigate("AddressPicker")}>
        <Text style={ui.primaryText}>Andere Adresse wählen</Text>
      </Pressable>
      <Pressable style={ui.secondary} onPress={() => navigation.navigate("Butler")}>
        <Text style={ui.secondaryText}>Zum Butler-Service</Text>
      </Pressable>
    </View>
  );
}
