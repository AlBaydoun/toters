import React, { useEffect, useState } from "react";
import { NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { StatusBar } from "expo-status-bar";
import { theme } from "./src/lib/theme";
import { loadSession } from "./src/lib/api";
import { DiscoverScreen } from "./src/screens/DiscoverScreen";
import { CheckoutScreen } from "./src/screens/CheckoutScreen";
import { TrackingScreen } from "./src/screens/TrackingScreen";
import { ButlerScreen } from "./src/screens/ButlerScreen";
import { ChatScreen } from "./src/screens/ChatScreen";
import { ReviewScreen } from "./src/screens/ReviewScreen";
import { BonusScreen } from "./src/screens/BonusScreen";
import { WalletScreen } from "./src/screens/WalletScreen";
import { TipScreen } from "./src/screens/TipScreen";
import { PlusScreen } from "./src/screens/PlusScreen";
import { ReferralScreen } from "./src/screens/ReferralScreen";
import { RecurringScreen } from "./src/screens/RecurringScreen";
import { GroupOrderScreen } from "./src/screens/GroupOrderScreen";
import { SearchScreen } from "./src/screens/SearchScreen";
import { PaymentMethodsScreen } from "./src/screens/PaymentMethodsScreen";
import { ReportIssueScreen } from "./src/screens/ReportIssueScreen";
import { ReceiptScreen } from "./src/screens/ReceiptScreen";
import { SignInScreen } from "./src/screens/SignInScreen";
import { MerchantScreen } from "./src/screens/MerchantScreen";
import { AddressPickerScreen } from "./src/screens/AddressPickerScreen";
import { WaitlistScreen } from "./src/screens/WaitlistScreen";

import type { RootStackParamList } from "./src/lib/navigation";
import { onNotificationTap, registerForPush } from "./src/lib/push";

const Stack = createNativeStackNavigator<RootStackParamList>();
const navigation = createNavigationContainerRef<RootStackParamList>();

/** Open what a tapped notification is about. Unknown targets just open the app. */
function openFromNotification(data: Record<string, string>) {
  if (!navigation.isReady()) return;
  if ((data.screen === "Tracking" || data.screen === "Chat") && data.orderId) navigation.navigate(data.screen, { orderId: data.orderId });
  else if (data.screen === "Recurring" || data.screen === "Referral") navigation.navigate(data.screen);
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    void loadSession()
      // Refresh the push token silently if permission was granted before.
      .then((token) => {
        setSignedIn(Boolean(token));
        return token ? registerForPush(false) : false;
      })
      .catch(() => undefined)
      .finally(() => setReady(true));
    return onNotificationTap(openFromNotification);
  }, []);

  if (!ready) return null;

  return (
    <NavigationContainer ref={navigation}>
      <StatusBar style="dark" />
      <Stack.Navigator
        initialRouteName={signedIn ? "Discover" : "SignIn"}
        screenOptions={{
          headerStyle: { backgroundColor: theme.colors.background },
          headerTintColor: theme.colors.text,
          headerShadowVisible: false,
          contentStyle: { backgroundColor: theme.colors.background },
        }}
      >
        <Stack.Screen name="SignIn" component={SignInScreen} options={{ headerShown: false }} />
        <Stack.Screen name="Discover" component={DiscoverScreen} options={{ title: "Liefero" }} />
        <Stack.Screen name="Merchant" component={MerchantScreen} options={{ title: "" }} />
        <Stack.Screen name="AddressPicker" component={AddressPickerScreen} options={{ title: "Lieferadresse" }} />
        <Stack.Screen name="Waitlist" component={WaitlistScreen} options={{ title: "" }} />
        <Stack.Screen name="Butler" component={ButlerScreen} options={{ title: "Butler" }} />
        <Stack.Screen name="Checkout" component={CheckoutScreen} options={{ title: "Kasse" }} />
        <Stack.Screen name="Tracking" component={TrackingScreen} options={{ title: "Deine Bestellung" }} />
        <Stack.Screen name="Chat" component={ChatScreen} options={{ title: "Chat mit dem Kurier" }} />
        <Stack.Screen name="Review" component={ReviewScreen} options={{ title: "Bewerten" }} />
        <Stack.Screen name="Bonus" component={BonusScreen} options={{ title: "Bonus" }} />
        <Stack.Screen name="Wallet" component={WalletScreen} options={{ title: "Guthaben" }} />
        <Stack.Screen name="Tip" component={TipScreen} options={{ title: "Trinkgeld" }} />
        <Stack.Screen name="Plus" component={PlusScreen} options={{ title: "Liefero Plus" }} />
        <Stack.Screen name="Referral" component={ReferralScreen} options={{ title: "Freunde einladen" }} />
        <Stack.Screen name="Recurring" component={RecurringScreen} options={{ title: "Daueraufträge" }} />
        <Stack.Screen name="GroupOrder" component={GroupOrderScreen} options={{ title: "Gruppenbestellung" }} />
        <Stack.Screen name="Search" component={SearchScreen} options={{ title: "Suche" }} />
        <Stack.Screen name="PaymentMethods" component={PaymentMethodsScreen} options={{ title: "Zahlungsarten" }} />
        <Stack.Screen name="ReportIssue" component={ReportIssueScreen} options={{ title: "Problem melden" }} />
        <Stack.Screen name="Receipt" component={ReceiptScreen} options={{ title: "Rechnung" }} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
