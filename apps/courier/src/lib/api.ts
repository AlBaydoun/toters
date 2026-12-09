import * as SecureStore from "expo-secure-store";

const BASE_URL = "http://10.0.2.2:4000/v1";

let accessToken: string | null = null;

export async function loadSession() {
  accessToken = await SecureStore.getItemAsync("courierAccessToken");
  return accessToken;
}

export async function saveSession(access: string, refresh: string, courierId: string) {
  accessToken = access;
  await SecureStore.setItemAsync("courierAccessToken", access);
  await SecureStore.setItemAsync("courierRefreshToken", refresh);
  await SecureStore.setItemAsync("courierId", courierId);
}

export async function getCourierId() {
  return SecureStore.getItemAsync("courierId");
}

export class ApiError extends Error {
  constructor(public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...init.headers,
    },
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = (payload as { error?: { code: string; message: string; details?: unknown } }).error;
    throw new ApiError(err?.code ?? "UNKNOWN", err?.message ?? "Fehler", err?.details);
  }
  return payload as T;
}

export interface ShiftState {
  active: boolean;
  shiftId?: string;
  startedAt?: string;
  dropsCompleted?: number;
  earnedCents?: number;
  projectedFloorCents?: number;
  projectedTopUpCents?: number;
  projectedTotalCents?: number;
}

export interface ShiftSummary {
  workedSeconds: number;
  dropsCompleted: number;
  earnedCents: number;
  wageFloorCents: number;
  topUpCents: number;
  totalPayableCents: number;
  complianceIssues: { code: string; message: string }[];
}

export interface AssignmentExplanation {
  assignmentId: string;
  decidedAt: string;
  factors: { code: string; explanation: string }[];
  humanReviewContact: string;
}

export interface ChatMessage {
  id: string;
  sender: "CUSTOMER" | "COURIER" | "SYSTEM";
  kind: "TEXT" | "IMAGE" | "QUICK_REPLY" | "LOCATION";
  body: string | null;
  mediaUrl: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface ChatThread {
  conversationId: string;
  closed: boolean;
  quickReplies: string[];
  messages: ChatMessage[];
}

/** Raw binary upload — one file, no other fields, so multipart adds nothing. */
export async function uploadImage(uri: string, mimeType: string) {
  const blob = await (await fetch(uri)).blob();
  const response = await fetch(`${BASE_URL}/media/upload`, {
    method: "POST",
    headers: {
      "Content-Type": mimeType,
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: blob,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = (payload as { error?: { code: string; message: string } }).error;
    throw new ApiError(err?.code ?? "UPLOAD_FAILED", err?.message ?? "Upload fehlgeschlagen.");
  }
  return payload as { mediaId: string; url: string; metadataStripped: boolean };
}

export function chatSocketUrl(orderId: string) {
  return `${BASE_URL.replace(/^http/, "ws")}/orders/${orderId}/chat/live`;
}

export interface CourierFeedback {
  rating: number | null;
  ratingCount: number;
  compliments: { code: string; count: number }[];
  reviews: {
    id: string;
    rating: number | null;
    comment: string | null;
    compliments: string[];
    createdAt: string;
    contested: boolean;
    resolved: boolean;
    canContest: boolean;
  }[];
  yourRights: { explanation: string; contact: string };
}

export const api = {
  feedback: () => request<CourierFeedback>("/me/courier/feedback"),

  contestReview: (reviewId: string, reason: string) =>
    request<{ contested: boolean; message: string }>(
      `/me/courier/feedback/${reviewId}/contest`,
      { method: "POST", body: JSON.stringify({ reason }) },
    ),

  setPhoto: (mediaId: string) =>
    request<{ photoUrl: string; consentAt: string | null }>("/me/courier/photo", {
      method: "PUT",
      body: JSON.stringify({ mediaId, consent: true }),
    }),

  removePhoto: () => request<{ removed: boolean }>("/me/courier/photo", { method: "DELETE" }),

  chat: (orderId: string) => request<ChatThread>(`/orders/${orderId}/chat`),
  /** A one-time code to call the other side through the platform's number. */
  startCall: (orderId: string) =>
    request<{ dial: string; code: string; dialString: string; expiresAt: string }>(`/orders/${orderId}/call`, {
      method: "POST",
      body: "{}",
    }),

  sendMessage: (
    orderId: string,
    body: { kind?: "TEXT" | "QUICK_REPLY"; body?: string; mediaId?: string },
  ) =>
    request<ChatMessage>(`/orders/${orderId}/chat/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  currentShift: (courierId: string) => request<ShiftState>(`/shifts/current?courierId=${courierId}`),

  startShift: (courierId: string) =>
    request<{ shiftId: string; startedAt: string; guaranteedHourlyRate: number }>("/shifts/start", {
      method: "POST",
      body: JSON.stringify({ courierId }),
    }),

  endShift: (shiftId: string, breakSeconds: number) =>
    request<ShiftSummary>(`/shifts/${shiftId}/end`, {
      method: "POST",
      body: JSON.stringify({ breakSeconds }),
    }),

  respondToOffer: (assignmentId: string, accept: boolean) =>
    request<{ status: string }>(`/dispatch/assignments/${assignmentId}/respond`, {
      method: "POST",
      body: JSON.stringify({ accept }),
    }),

  explainAssignment: (assignmentId: string) =>
    request<AssignmentExplanation>(`/dispatch/assignments/${assignmentId}/explanation`),

  // The courier id comes from the token; the server ignores it in the body.
  pingLocation: (_courierId: string, latitude: number, longitude: number, accuracy?: number) =>
    request<{ ok: boolean }>("/dispatch/location", {
      method: "POST",
      body: JSON.stringify({ latitude, longitude, accuracy }),
    }),

  login: (email: string, password: string) =>
    request<{ accessToken: string; refreshToken: string; courier: { id: string; firstName: string } }>(
      "/auth/courier/login",
      { method: "POST", body: JSON.stringify({ email, password }) },
    ),

  /** Public: no account needed to apply. */
  apply: (body: {
    firstName: string; lastName: string; email: string; phone: string; citySlug: string;
    vehicle: "BICYCLE" | "E_BIKE" | "E_SCOOTER" | "CAR" | "ON_FOOT";
    dateOfBirth: string; hoursPerWeek: number; rightToWork: true;
  }) => request<{ id: string; message: string }>("/couriers/applications", { method: "POST", body: JSON.stringify(body) }),

  job: (orderId: string) => request<CourierJob>(`/courier/orders/${orderId}`),

  /** One shop's part of a two-shop order collected. The last one sends the order out. */
  pickedUpAt: (orderId: string, merchantId: string) =>
    request<{ status: string; remainingPickups: number }>(`/orders/${orderId}/pickups/${merchantId}`, {
      method: "POST",
      body: "{}",
    }),

  transition: (orderId: string, to: string) =>
    request<{ status: string; settlement?: unknown }>(`/orders/${orderId}/transition`, {
      method: "POST",
      // actorType is no longer accepted from the body — it comes from the token.
      body: JSON.stringify({ to }),
    }),

  proposeSubstitution: (orderId: string, orderItemId: string, replacementProductId: string | null) =>
    request<{ priceDelta: number; expiresInSeconds: number }>(`/orders/${orderId}/substitutions`, {
      method: "POST",
      body: JSON.stringify({ orderItemId, replacementProductId }),
    }),

  markUnavailable: (orderId: string, itemId: string) =>
    request<{ newTotal: number }>(`/orders/${orderId}/items/${itemId}/unavailable`, { method: "POST" }),

  verifyAge: (orderId: string, verified: boolean, documentType: string | null) =>
    request<{ verified: boolean }>(`/orders/${orderId}/age-check`, {
      method: "POST",
      body: JSON.stringify({ verified, documentType }),
    }),
};

export interface CourierJob {
  id: string;
  reference: string;
  status: string;
  multiStore: boolean;
  requiredAge: number | null;
  ageVerified: boolean;
  /** In collection order: ambient goods first, hot food last. */
  pickups: { merchantId: string; name: string; address: string; ready: boolean; pickedUp: boolean; itemCount: number }[];
  dropoff: {
    /** This order's instructions, e.g. "Vor der Tür abstellen". */
    instructions: string[];
    orderNote: string | null;
    street: string; floor: string | null; entryCode: string | null; note: string | null;
    postalCode: string; city: string;
  };
}

/** Register this device for push notifications (transactional only). */
export function registerPushToken(token: string, platform: "ios" | "android") {
  return request<void>("/me/push-tokens", { method: "POST", body: JSON.stringify({ token, platform }) });
}
