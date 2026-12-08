import React, { useEffect, useState } from "react";
import { NavigationContainer, createNavigationContainerRef } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { StatusBar } from "expo-status-bar";
import { loadSession } from "./src/lib/api";
import type { RootStackParamList } from "./src/lib/navigation";
import { onNotificationTap, registerForPush } from "./src/lib/push";
import { ShiftScreen } from "./src/screens/ShiftScreen";
import { OfferScreen } from "./src/screens/OfferScreen";
import { DeliveryScreen } from "./src/screens/DeliveryScreen";
import { AgeCheckScreen } from "./src/screens/AgeCheckScreen";
import { ChatScreen } from "./src/screens/ChatScreen";
import { FeedbackScreen } from "./src/screens/FeedbackScreen";
import { LoginScreen } from "./src/screens/LoginScreen";
import { ApplyScreen } from "./src/screens/ApplyScreen";

const Stack = createNativeStackNavigator<RootStackParamList>();
const navigation = createNavigationContainerRef<RootStackParamList>();

function openFromNotification(data: Record<string, string>) {
  if (!navigation.isReady()) return;
  if (data.screen === "Offer" && data.assignmentId && data.orderId) {
    navigation.navigate("Offer", { assignmentId: data.assignmentId, orderId: data.orderId });
  } else if (data.screen === "Chat" && data.orderId) {
    navigation.navigate("Chat", { orderId: data.orderId });
  }
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    void loadSession()
      .then(async (token) => {
        setSignedIn(Boolean(token));
        if (token) await registerForPush(false).catch(() => undefined);
      })
      .finally(() => setReady(true));
    return onNotificationTap(openFromNotification);
  }, []);
  if (!ready) return null;

  return (
    <NavigationContainer ref={navigation}>
      <StatusBar style="light" />
      <Stack.Navigator
        initialRouteName={signedIn ? "Shift" : "Login"}
        screenOptions={{
          headerStyle: { backgroundColor: "#14201B" },
          headerTintColor: "#F4F7F5",
          headerShadowVisible: false,
          contentStyle: { backgroundColor: "#14201B" },
        }}
      >
        <Stack.Screen name="Login" component={LoginScreen} options={{ title: "Liefero Kurier" }} />
        <Stack.Screen name="Apply" component={ApplyScreen} options={{ title: "Bewerben" }} />
        <Stack.Screen name="Shift" component={ShiftScreen} options={{ title: "Liefero Kurier" }} />
        <Stack.Screen
          name="Offer"
          component={OfferScreen}
          options={{ headerShown: false, presentation: "fullScreenModal" }}
        />
        <Stack.Screen name="Delivery" component={DeliveryScreen} options={{ title: "Lieferung" }} />
        <Stack.Screen name="AgeCheck" component={AgeCheckScreen} options={{ title: "Ausweiskontrolle" }} />
        <Stack.Screen name="Chat" component={ChatScreen} options={{ title: "Chat mit dem Kunden" }} />
        <Stack.Screen name="Feedback" component={FeedbackScreen} options={{ title: "Deine Bewertungen" }} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
