import * as SecureStore from "expo-secure-store";

const BASE_URL = "http://10.0.2.2:4000/v1"; // Android emulator -> host machine

let accessToken: string | null = null;

export async function loadSession() {
  accessToken = await SecureStore.getItemAsync("accessToken");
  return accessToken;
}

export async function saveSession(access: string, refresh: string) {
  accessToken = access;
  await SecureStore.setItemAsync("accessToken", access);
  await SecureStore.setItemAsync("refreshToken", refresh);
}

export async function clearSession() {
  accessToken = null;
  await SecureStore.deleteItemAsync("accessToken");
  await SecureStore.deleteItemAsync("refreshToken");
}

export class ApiError extends Error {
  constructor(public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...init.headers,
    },
  });

  // One transparent refresh attempt, then surface the failure to the caller.
  if (response.status === 401 && retry) {
    const refreshed = await tryRefresh();
    if (refreshed) return request<T>(path, init, false);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = (payload as { error?: { code: string; message: string; details?: unknown } }).error;
    throw new ApiError(err?.code ?? "UNKNOWN", err?.message ?? "Something went wrong.", err?.details);
  }
  return payload as T;
}

async function tryRefresh(): Promise<boolean> {
  const refreshToken = await SecureStore.getItemAsync("refreshToken");
  if (!refreshToken) return false;
  try {
    const response = await fetch(`${BASE_URL}/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    if (!response.ok) return false;
    const data = (await response.json()) as { accessToken: string; refreshToken: string };
    await saveSession(data.accessToken, data.refreshToken);
    return true;
  } catch {
    return false;
  }
}

/**
 * Image upload. Sent as a raw binary body rather than multipart: there is
 * exactly one file and no other fields, so multipart would only add framing.
 */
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

export const api = {
  requestOtp: (destination: string) =>
    request<{ sent: boolean }>("/auth/otp/request", { method: "POST", body: JSON.stringify({ destination }) }),

  verifyOtp: (destination: string, code: string) =>
    request<{ accessToken: string; refreshToken: string }>("/auth/otp/verify", {
      method: "POST",
      body: JSON.stringify({ destination, code }),
    }),

  discover: (latitude: number, longitude: number, type?: string) =>
    request<DiscoverResponse>(
      `/discover?latitude=${latitude}&longitude=${longitude}${type ? `&type=${type}` : ""}`,
    ),

  merchant: (slug: string) => request<MerchantDetail>(`/merchants/${slug}`),

  cart: () => request<Cart>("/cart"),

  /** `addToSameDelivery` adds a second nearby store to one delivery, for an extra pickup fee. */
  addToCart: (productId: string, quantity: number, optionIds: string[] = [], addToSameDelivery = false) =>
    request<Cart>("/cart/items", {
      method: "POST",
      body: JSON.stringify({ productId, quantity, optionIds, addToSameDelivery }),
    }),

  updateCartItem: (itemId: string, quantity: number) =>
    request<Cart>(`/cart/items/${itemId}`, { method: "PATCH", body: JSON.stringify({ quantity }) }),

  quote: (addressId: string, opts: { promoCode?: string; tipAmount?: number; useCredit?: boolean } = {}) =>
    request<Quote>("/checkout/quote", { method: "POST", body: JSON.stringify({ addressId, ...opts }) }),

  checkout: (
    addressId: string,
    opts: {
      promoCode?: string; tipAmount?: number; useCredit?: boolean;
      dropoff?: { options: DropoffOption[]; note?: string };
    } = {},
  ) =>
    request<CheckoutResult>("/checkout", { method: "POST", body: JSON.stringify({ addressId, ...opts }) }),

  orders: () => request<OrderSummary[]>("/orders"),

  tracking: (orderId: string) => request<Tracking>(`/orders/${orderId}/tracking`),

  cancelOrder: (orderId: string, reason?: string) =>
    request<CancelResult>(`/orders/${orderId}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),

  addresses: () => request<Address[]>("/me/addresses"),

  createAddress: (body: Omit<Address, "id" | "serviceable">) =>
    request<Address>("/me/addresses", { method: "POST", body: JSON.stringify(body) }),

  serviceability: (latitude: number, longitude: number) =>
    request<{ serviceable: boolean; zoneId: string | null; cityName: string | null }>(
      `/serviceability?latitude=${latitude}&longitude=${longitude}`,
    ),

  wallet: () => request<Wallet>("/me/wallet"),

  topUpQuote: (amount: number) =>
    request<TopUpQuote & { valid: boolean; reason: string | null }>(
      `/wallet/topup/quote?amount=${amount}`,
    ),

  topUp: (amount: number, methodId?: string) =>
    request<{ topUpId: string; credited: number; requiresAction: boolean }>("/wallet/topup", {
      method: "POST",
      body: JSON.stringify({ amount, methodId }),
    }),

  refundWallet: () =>
    request<{ refunded: number; remainingGranted: number; explanation: string }>(
      "/wallet/refund",
      { method: "POST" },
    ),

  tipOrder: (orderId: string, amount: number) =>
    request<{ tipId: string; amount: number; note: string }>(`/orders/${orderId}/tip`, {
      method: "POST",
      body: JSON.stringify({ amount }),
    }),

  cashback: () => request<CashbackOverview>("/me/cashback"),

  cashbackPreview: (params: {
    itemsSubtotal: number; discountTotal?: number; creditApplied?: number; merchantId?: string;
  }) => {
    const query = new URLSearchParams({
      itemsSubtotal: String(params.itemsSubtotal),
      discountTotal: String(params.discountTotal ?? 0),
      creditApplied: String(params.creditApplied ?? 0),
      ...(params.merchantId ? { merchantId: params.merchantId } : {}),
    });
    return request<CashbackPreview>(`/cashback/preview?${query.toString()}`);
  },

  courierProfile: (courierId: string) => request<CourierProfile>(`/couriers/${courierId}/profile`),

  submitReview: (
    orderId: string,
    body: {
      rating: number; comment?: string;
      courierRating?: number; courierComment?: string; compliments?: string[];
    },
  ) =>
    request<{ id: string; rating: number; courierRating: number | null }>(
      `/orders/${orderId}/review`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  chat: (orderId: string) => request<ChatThread>(`/orders/${orderId}/chat`),
  /** A one-time code to call the other side through the platform's number. */
  startCall: (orderId: string) =>
    request<{ dial: string; code: string; dialString: string; expiresAt: string }>(`/orders/${orderId}/call`, {
      method: "POST",
      body: "{}",
    }),

  sendMessage: (
    orderId: string,
    body: { kind?: "TEXT" | "QUICK_REPLY" | "LOCATION"; body?: string; mediaId?: string; latitude?: number; longitude?: number },
  ) =>
    request<ChatMessage>(`/orders/${orderId}/chat/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // --- Search and recommendations -----------------------------------------
  search: (latitude: number, longitude: number, q: string, merchantId?: string) =>
    request<SearchResponse>(
      `/search?latitude=${latitude}&longitude=${longitude}&q=${encodeURIComponent(q)}${merchantId ? `&merchantId=${merchantId}` : ""}`,
    ),
  recommendations: (latitude: number, longitude: number) =>
    request<RecommendationsResponse>(`/me/recommendations?latitude=${latitude}&longitude=${longitude}`),
  setPersonalisedRecommendations: (on: boolean) =>
    request<{ personalisedRecommendations: boolean }>("/me/preferences", {
      method: "PATCH",
      body: JSON.stringify({ personalisedRecommendations: on }),
    }),

  // --- Payment methods -------------------------------------------------------
  paymentMethods: () => request<SavedPaymentMethod[]>("/me/payment-methods"),
  makeDefaultPaymentMethod: (id: string) =>
    request<{ id: string }>(`/me/payment-methods/${id}/default`, { method: "POST", body: "{}" }),
  removePaymentMethod: (id: string) =>
    request<{ removed: true; newDefaultId?: string | null; subscriptionMovedTo?: string | null; pausedRecurring: number }>(
      `/me/payment-methods/${id}`,
      { method: "DELETE" },
    ),

  // --- Problems and receipts ---------------------------------------------------
  reportIssue: (
    orderId: string,
    body: {
      kind: IssueKind; remedy: "REFUND_TO_PAYMENT" | "CREDIT";
      items: { orderItemId: string; quantity: number }[]; description?: string; photoMediaIds?: string[];
    },
  ) =>
    request<{ id: string; status: "OPEN" | "RESOLVED"; refunded?: number; respondBy?: string; claimedAmount?: number }>(
      `/orders/${orderId}/issues`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  myIssues: () => request<IssueSummary[]>("/me/issues"),
  receipt: (orderId: string) => request<{ subject: string; text: string }>(`/orders/${orderId}/receipt`),

  // --- Liefero Plus -------------------------------------------------------
  plans: () => request<Plan[]>("/plans"),
  subscription: () => request<SubscriptionState>("/me/subscription"),
  subscribe: (planCode: string, consentToImmediateStart: boolean, idempotencyKey: string) =>
    request<{ id: string; status: string; trialDays: number }>("/me/subscription", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ planCode, consentToImmediateStart }),
    }),
  cancellationPreview: () =>
    request<{ effectiveAt: string; duringTrial: boolean; confirmButtonLabel: string; note: string }>(
      "/me/subscription/cancellation",
    ),
  cancelSubscription: (reason?: string) =>
    request<{ cancelled: true; receivedAt: string; effectiveAt: string; message: string }>("/me/subscription/cancel", {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),

  // --- Referrals ------------------------------------------------------------
  referral: () => request<ReferralOverview>("/me/referral"),
  applyReferral: (code: string) =>
    request<{ id: string; reward: number; unlocksWith: string }>("/me/referral/apply", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),

  // --- Recurring orders -----------------------------------------------------
  recurring: () => request<RecurringOrder[]>("/me/recurring"),
  createRecurring: (body: {
    merchantId: string; addressId: string; frequency: "WEEKLY" | "BIWEEKLY";
    weekday: number; localTime: string; priceCeiling: number;
    items: { productId: string; quantity: number; optionIds?: string[] }[];
  }) => request<RecurringOrder & { currentTotal: number }>("/me/recurring", { method: "POST", body: JSON.stringify(body) }),
  updateRecurring: (id: string, body: { status?: "ACTIVE" | "PAUSED"; skipNext?: boolean; priceCeiling?: number }) =>
    request<RecurringOrder>(`/me/recurring/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRecurring: (id: string) => request<{ status: "CANCELLED" }>(`/me/recurring/${id}`, { method: "DELETE" }),
  runRecurringNow: (id: string) =>
    request<{ outcome: string; orderId: string }>(`/me/recurring/${id}/run-now`, { method: "POST", body: "{}" }),

  // --- Group orders ---------------------------------------------------------
  createGroup: (merchantId: string, addressId: string) =>
    request<{ id: string; joinCode: string; expiresAt: string }>("/group-orders", {
      method: "POST",
      body: JSON.stringify({ merchantId, addressId }),
    }),
  joinGroup: (code: string) =>
    request<GroupOrder>("/group-orders/join", { method: "POST", body: JSON.stringify({ code }) }),
  group: (id: string) => request<GroupOrder>(`/group-orders/${id}`),
  setGroupItems: (id: string, items: { productId: string; quantity: number; optionIds?: string[] }[]) =>
    request<GroupOrder>(`/group-orders/${id}/items`, { method: "PUT", body: JSON.stringify({ items }) }),
  lockGroup: (id: string, unpaidPolicy: "DROP_ITEMS" | "HOST_COVERS") =>
    request<GroupOrder>(`/group-orders/${id}/lock`, { method: "POST", body: JSON.stringify({ unpaidPolicy }) }),
  unlockGroup: (id: string) => request<GroupOrder>(`/group-orders/${id}/unlock`, { method: "POST", body: "{}" }),
  confirmGroupShare: (id: string, actionCompleted = false, useCredit = false) =>
    request<GroupOrder & { requiresAction?: boolean; actionToken?: string | null }>(`/group-orders/${id}/confirm`, {
      method: "POST",
      body: JSON.stringify({ actionCompleted, useCredit }),
    }),
  placeGroup: (id: string, useCredit = false) =>
    request<{
      orderId: string;
      grandTotal: number;
      creditApplied: number;
      shares: { participantId: string; amount: number; credit: number }[];
      requiresAction: boolean;
    }>(`/group-orders/${id}/place`, { method: "POST", body: JSON.stringify({ useCredit }) }),
  leaveGroup: (id: string) => request<{ left: true }>(`/group-orders/${id}/me`, { method: "DELETE" }),

  createButler: (body: { addressId: string; request: string; budget: number }) =>
    request<{ orderId: string; reference: string; authorisedTotal: number }>("/butler", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};

// --- Response shapes -------------------------------------------------------

export interface Address {
  id: string;
  label: string | null;
  street: string;
  houseNumber: string;
  floor: string | null;
  entryCode: string | null;
  postalCode: string;
  city: string;
  latitude: number;
  longitude: number;
  deliveryNote: string | null;
  isDefault: boolean;
  serviceable: boolean;
}

export interface MerchantCard {
  id: string; slug: string; name: string; type: string;
  logoUrl: string | null; coverUrl: string | null;
  rating: number; ratingCount: number; distanceKm: number;
  deliveryFee: number; minimumBasket: number; etaMinutes: number;
  isOpen: boolean; sponsored: boolean;
}

export interface DiscoverResponse {
  serviceable: boolean;
  zoneId: string | null;
  merchants: MerchantCard[];
  waitlistEligible?: boolean;
}

export interface Product {
  id: string; name: string; description: string | null; imageUrl: string | null;
  price: number; compareAtPrice: number | null;
  unitPrice: string | null;
  allergens: string[]; additives: string[]; allergenDataComplete: boolean;
  minimumAge: number | null; depositScheme: string; nutriScore: string | null;
  inStock: boolean;
  optionGroups?: { id: string; name: string; minSelect: number; maxSelect: number; options: { id: string; name: string; priceDelta: number }[] }[];
}

export interface MerchantDetail {
  id: string; slug: string; name: string; type: string;
  description: string | null; coverUrl: string | null;
  rating: number; ratingCount: number; isOpen: boolean;
  trader: { legalName: string; legalAddress: string; registrationNo: string; vatId: string; contactEmail: string };
  categories: { id: string; name: string; products: Product[] }[];
}

export interface Cart {
  id: string; merchantId: string | null;
  items: { id: string; productId: string; name: string; imageUrl: string | null; unitPrice: number; quantity: number; lineTotal: number; allergens: string[]; minimumAge: number | null }[];
  subtotal: number;
  requiredAge: number | null;
}

export interface Quote {
  itemsSubtotal: number; depositTotal: number; deliveryFee: number; serviceFee: number;
  smallBasketSurcharge: number; discountTotal: number; creditApplied: number;
  tipAmount: number; grandTotal: number;
  vatBreakdown: Record<string, number>; totalVat: number;
  requiredAge: number | null;
}

export interface CheckoutResult {
  orderId: string; reference: string; status: string; grandTotal: number;
  withdrawalNotice: string; nextAction: string;
}

export interface OrderSummary {
  id: string; reference: string; status: string; isActive: boolean;
  merchantName: string; merchantLogo: string | null;
  grandTotal: number; itemCount: number; etaMinutes: number | null;
  placedAt: string | null; deliveredAt: string | null;
}

export interface TopUpQuote {
  amount: number;
  bonus: number;
  bonusBps: number;
  credited: number;
  nextTier: { threshold: number; bonusBps: number; extraNeeded: number } | null;
}

export interface Wallet {
  balance: number;
  purchased: number;
  granted: number;
  expiringWithin60Days: number;
  limits: { minTopUp: number; maxTopUp: number; maxBalance: number };
  topUpTiers: { threshold: number; bonusBps: number }[];
  refundable: number;
  refundExplanation: string;
  topUps: {
    id: string; amount: number; bonus: number;
    credited: number; refunded: number; createdAt: string;
  }[];
}

export interface CashbackPreview {
  amount: number;
  effectiveBps: number;
  tierBps: number;
  campaignBps: number;
  capped: boolean;
  campaigns: { id: string; label: string; bonusBps: number }[];
  exclusions: string | null;
}

export interface CashbackOverview {
  balance: number;
  tier: "BRONZE" | "SILVER" | "GOLD";
  currentRateBps: number;
  tierRates: Record<string, number>;
  capPerOrder: number;
  lifetimeEarned: number;
  expiringWithin60Days: number;
  activeCampaigns: { id: string; label: string; bonusBps: number; merchantId: string | null }[];
  history: {
    id: string; orderReference: string; merchantName: string;
    amount: number; clawedBack: number; net: number;
    rateBps: number; expiresAt: string; createdAt: string;
  }[];
}

export interface CourierProfile {
  id: string;
  firstName: string;
  vehicle: string;
  photoUrl: string | null;
  rating: number | null;
  ratingCount: number;
  deliveries: number;
  topCompliments: { code: string; count: number }[];
}

export interface ChatMessage {
  id: string;
  sender: "CUSTOMER" | "COURIER" | "SYSTEM";
  kind: "TEXT" | "IMAGE" | "QUICK_REPLY" | "LOCATION";
  body: string | null;
  mediaUrl: string | null;
  latitude: number | null;
  longitude: number | null;
  readAt: string | null;
  createdAt: string;
}

export interface ChatThread {
  conversationId: string;
  closed: boolean;
  quickReplies: string[];
  messages: ChatMessage[];
}

export interface Tracking {
  id: string; reference: string; status: string; etaMinutes: number | null;
  requiredAge: number | null; ageVerifiedAt: string | null;
  merchant: { name: string; latitude: number; longitude: number } | null;
  destination: { latitude: number; longitude: number };
  courier: {
    id: string;
    firstName: string;
    vehicle: string;
    rating: number | null;
    ratingCount: number;
    photoUrl: string | null;
  } | null;
  courierPosition: { latitude: number; longitude: number; recordedAt: string } | null;
  courierBearing: number | null;
  route: {
    points: { latitude: number; longitude: number }[];
    distanceMeters: number;
    durationSeconds: number;
  } | null;
  timeline: { status: string; at: string }[];
  lines: { id: string; name: string; quantity: number; lineTotal: number }[];
  deliveredAt: string | null;
  cancellation: { tier: string; customerMayCancel: boolean; explanationKey: string };
}

/**
 * What a cancellation did with the money. Card money goes back to the card and
 * credit back to the wallet — reported separately, because they are.
 * The `null`s mean the unwind is still being processed.
 */
export interface CancelResult {
  status: "CANCELLED";
  charged: number;
  cardHoldReleased: boolean | null;
  capturedFromCard: number | null;
  creditRestored: number | null;
  settlementPending: boolean;
}

export interface Plan {
  code: string;
  interval: "MONTHLY" | "ANNUAL";
  price: number;
  trialDays: number;
  benefits: { freeDeliveryThreshold: number | null; serviceFeeDiscountBps: number; cashbackBoostBps: number };
  terms: { initialTermMonths: number; afterInitialTerm: string; cancellation: string; withdrawal: string; trial: string | null };
}

export type SubscriptionState =
  | { active: false; cancellationButtonLabel: string }
  | {
      active: true;
      id: string;
      status: "TRIALING" | "ACTIVE" | "CANCELLING";
      planCode: string;
      period: { start: string; end: string; price: number; inTrial: boolean };
      cancelEffectiveAt: string | null;
      savings: {
        periodPrice: number; deliveryFeesSaved: number; serviceFeesSaved: number;
        extraCashback: number; totalSaved: number; net: number; paysForItself: boolean;
      };
      cancellationButtonLabel: string;
    };

export interface ReferralOverview {
  code: string;
  rewards: { friendGets: number; youGet: number; qualifyingOrderMinimum: number; holdDays: number };
  terms: string;
  stats: { invited: number; pending: number; rewarded: number; earned: number };
}

export interface RecurringOrder {
  id: string;
  status: "ACTIVE" | "PAUSED" | "CANCELLED";
  frequency: "WEEKLY" | "BIWEEKLY";
  weekday: number;
  localTime: string;
  priceCeiling: number;
  nextRunAt: string | null;
  skipNext: boolean;
  merchantName?: string;
  upcoming?: string[];
}

export interface GroupOrder {
  id: string;
  status: "OPEN" | "LOCKED" | "PLACED" | "CANCELLED";
  joinCode: string | null;
  expiresAt: string;
  isHost: boolean;
  unpaidPolicy: "DROP_ITEMS" | "HOST_COVERS";
  placedOrderId: string | null;
  participants: {
    id: string; isYou: boolean; isHost: boolean;
    status: "JOINED" | "CONFIRMED" | "REQUIRES_ACTION" | "LEFT";
    items: { productId: string; quantity: number; optionIds: string[]; note: string | null }[];
    amountDue: number | null;
    /** Wallet credit set aside for this share; shown to its owner and the host. */
    creditReserved: number | null;
  }[];
}

export type DropoffOption = "LEAVE_AT_DOOR" | "HAND_TO_ME" | "RING_BELL" | "DONT_RING" | "CALL_ON_ARRIVAL";
export type IssueKind = "MISSING_ITEM" | "WRONG_ITEM" | "DAMAGED_ITEM" | "QUALITY" | "LATE" | "OTHER";

export interface SearchResponse {
  query: string;
  results: {
    productId: string; name: string; price: number; imageUrl: string | null; category: string | null;
    minimumAge: number | null; sellable: boolean; distanceKm: number;
    merchant: { id: string; slug: string; name: string; type: string } | null;
  }[];
}

export interface RecommendedItem {
  productId: string; name: string; price: number; imageUrl: string | null;
  merchant: { id: string; slug: string; name: string } | null;
  reason: string;
}

export interface RecommendationsResponse {
  personalised: boolean;
  orderAgain: RecommendedItem[];
  popularNearby: RecommendedItem[];
  yourStores: { id: string; slug: string; name: string; logoUrl: string | null }[];
  mainParameters: string;
}

export interface SavedPaymentMethod {
  id: string; type: string; brand: string | null; last4: string | null;
  expiryMonth: number | null; expiryYear: number | null; isDefault: boolean;
}

export interface IssueSummary {
  id: string; orderReference: string; kind: IssueKind; status: "OPEN" | "RESOLVED" | "REJECTED";
  remedy: string; claimedAmount: number; refundedAmount: number; respondBy: string;
  resolvedAt: string | null; resolutionNote: string | null;
}

/** Register this device for push notifications (transactional only). */
export function registerPushToken(token: string, platform: "ios" | "android") {
  return request<void>("/me/push-tokens", { method: "POST", body: JSON.stringify({ token, platform }) });
}
