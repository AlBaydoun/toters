import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { registerPushToken } from "./api";

/**
 * Push registration for the courier app. Asked at sign-in: job offers expire
 * in seconds, and without push a courier with the app in the background would
 * miss them.
 */

Notifications.setNotificationHandler({
  // An offer is worth a sound even while the app is open on another screen.
  handleNotification: async () => ({ shouldShowAlert: true, shouldPlaySound: true, shouldSetBadge: false }),
});

export async function registerForPush(ask: boolean): Promise<boolean> {
  if (!Device.isDevice) return false; // Simulators have no push token.
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync("offers", {
      name: "Aufträge",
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
