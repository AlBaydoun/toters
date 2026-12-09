import { Alert, Linking } from "react-native";
import { api, ApiError } from "./api";

/**
 * Call the other side of a delivery without either learning the other's
 * number. The API hands out a one-time code; the dialler calls the platform's
 * number and sends the code itself. The code is also shown, for phones that
 * do not send it automatically.
 */
export async function startMaskedCall(orderId: string) {
  try {
    const call = await api.startCall(orderId);
    Alert.alert(
      "Anruf über Liefero",
      `Wir verbinden dich über ${call.dial}. Falls nach dem Code gefragt wird: ${call.code}. ` +
        "Deine Nummer wird nicht weitergegeben, und das Gespräch wird nicht aufgezeichnet.",
      [
        { text: "Abbrechen", style: "cancel" },
        { text: "Anrufen", onPress: () => void Linking.openURL(call.dialString).catch(() => undefined) },
      ],
    );
  } catch (error) {
    Alert.alert("Anruf nicht möglich", error instanceof ApiError ? error.message : "Bitte nutze den Chat.");
  }
}
