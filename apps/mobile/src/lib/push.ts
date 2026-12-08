import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { registerPushToken } from "./api";

/**
 * Push registration for the customer app.
 *
 * The permission is asked for at a moment it obviously helps — right after an
 * order is placed ("we'll tell you when it's on its way") — not on first
 * launch, when it reads as a demand. After that, the token is refreshed
 * silently on start, because tokens can change.
 */

Notifications.setNotificationHandler({
  // In the foreground the screen already shows the order; no banner on top.
  handleNotification: async () => ({ shouldShowAlert: false, shouldPlaySound: false, shouldSetBadge: false }),
});

export async function registerForPush(ask: boolean): Promise<boolean> {
  if (!Device.isDevice) return false; // Simulators have no push token.
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync("orders", {
      name: "Bestellungen",
      importance: Notifications.AndroidImportance.HIGH,
    });
  }
  const current = await Notifications.getPermissionsAsync();
  let granted = current.granted;
  if (!granted && ask && current.canAskAgain) granted = (await Notifications.requestPermissionsAsync()).granted;
  if (!granted) return false;

  const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
  if (!projectId) return false; // Set by `eas init`; without it Expo cannot issue a token.
  const { data: token } = await Notifications.getExpoPushTokenAsync({ projectId });
  await registerPushToken(token, Platform.OS === "ios" ? "ios" : "android").catch(() => undefined);
  return true;
}

/** Where a tapped notification should open, from the data the server sent. */
export function onNotificationTap(open: (data: Record<string, string>) => void) {
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
    open((response.notification.request.content.data ?? {}) as Record<string, string>);
  });
  return () => subscription.remove();
}
