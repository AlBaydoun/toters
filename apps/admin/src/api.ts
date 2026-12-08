/**
 * The admin console's API client.
 *
 * Sessions live in sessionStorage, not localStorage: closing the tab ends the
 * session, which is the right default for a tool that can refund money. An
 * expired access token is refreshed once; a refused refresh signs out.
 */
const BASE_URL = "/v1";
const store = window.sessionStorage;

export class ApiError extends Error {
  constructor(public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export function isSignedIn() {
  return store.getItem("adminAccess") != null;
}

export function signOut() {
  store.removeItem("adminAccess");
  store.removeItem("adminRefresh");
  store.removeItem("adminRole");
}

export function role(): Role | null {
  return store.getItem("adminRole") as Role | null;
}

export type Role = "OWNER" | "OPS" | "SUPPORT";

async function refresh(): Promise<boolean> {
  const refreshToken = store.getItem("adminRefresh");
  if (!refreshToken) return false;
  const response = await fetch(`${BASE_URL}/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });
  if (!response.ok) return false;
  const body = (await response.json()) as { accessToken: string; refreshToken: string };
  store.setItem("adminAccess", body.accessToken);
  store.setItem("adminRefresh", body.refreshToken);
  return true;
}

async function request<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const token = store.getItem("adminAccess");
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init.headers,
    },
  });
  if (response.status === 401 && retry && token) {
    if (await refresh()) return request<T>(path, init, false);
    signOut();
    window.location.reload();
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = (payload as { error?: { code: string; message: string; details?: unknown } }).error;
    throw new ApiError(err?.code ?? "UNKNOWN", err?.message ?? "Fehler", err?.details);
  }
  return payload as T;
}

const post = <T>(path: string, body: unknown = {}) => request<T>(path, { method: "POST", body: JSON.stringify(body) });

export const api = {
  async login(email: string, password: string, code: string) {
    const result = await post<{ accessToken: string; refreshToken: string; admin: { name: string; role: Role } }>(
      "/auth/admin/login",
      { email, password, code },
    );
    store.setItem("adminAccess", result.accessToken);
    store.setItem("adminRefresh", result.refreshToken);
    store.setItem("adminRole", result.admin.role);
    return result;
  },
  setupTotp: (token: string) => post<{ secret: string; otpauthUri: string }>("/auth/setup-totp", { token }),
  setupPassword: (token: string, password: string, totpCode: string) =>
    post<{ ok: true }>("/auth/setup-password", { token, password, totpCode }),
  me: () => request<{ id: string; name: string; email: string; role: Role }>("/admin/me"),

  supportCases: (status: "OPEN" | "RESOLVED" | "REJECTED") => request<SupportCase[]>(`/admin/support/cases?status=${status}`),
  resolveCase: (id: string, body: { approve: boolean; amount?: number; note?: string }) =>
    post<{ status: string }>(`/admin/support/cases/${id}/resolve`, body),

  applications: <K extends "merchants" | "couriers">(kind: K) =>
    request<K extends "merchants" ? MerchantApplication[] : CourierApplication[]>(`/admin/applications/${kind}`),
  approveMerchant: (id: string, body: { citySlug: string; registrationNo?: string; vatId?: string; latitude?: number; longitude?: number }) =>
    post<{ merchantId: string }>(`/admin/applications/merchants/${id}/approve`, body),
  approveCourier: (id: string) => post<{ courierId: string }>(`/admin/applications/couriers/${id}/approve`),
  reject: (kind: "merchants" | "couriers", id: string, note: string) =>
    post<{ status: string }>(`/admin/applications/${kind}/${id}/reject`, { note }),

  pendingMerchants: () => request<PendingMerchant[]>("/admin/merchants?status=PENDING_VERIFICATION"),
  verifyMerchant: (id: string) =>
    post<{ status: string }>(`/admin/merchants/${id}/verify`, {
      identityDocumentChecked: true, tradeRegisterChecked: true, payoutAccountChecked: true,
    }),
  onboardingCouriers: () => request<OnboardingCourier[]>("/admin/couriers?status=ONBOARDING"),
  activateCourier: (id: string) => post<{ status: string }>(`/admin/couriers/${id}/activate`),

  staff: () => request<StaffMember[]>("/admin/staff"),
  inviteStaff: (body: { email: string; name: string; role: Role }) => post<{ id: string }>("/admin/staff", body),
  updateStaff: (id: string, body: { role?: Role; disabled?: boolean }) =>
    request<{ id: string }>(`/admin/staff/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  audit: () => request<AuditEntry[]>("/admin/audit"),
};

export interface SupportCase {
  id: string; kind: string; remedy: string; status: string; claimedAmount: number; refundedAmount: number;
  description: string | null; decision: string; respondBy: string; createdAt: string; overdue: boolean;
  items: { orderItemId: string; quantity: number }[];
  photoUrls: string[];
  order: { reference: string; grandTotal: number; items: { id: string; nameSnapshot: string; quantity: number; lineTotal: number }[] };
}
export interface MerchantApplication {
  id: string; businessName: string; legalForm: string; registrationNo: string | null; vatId: string | null;
  street: string; houseNumber: string; postalCode: string; city: string; latitude: number | null; longitude: number | null;
  storeType: string; website: string | null; menuUrl: string | null; contactName: string; contactEmail: string;
  contactPhone: string; createdAt: string;
}
export interface CourierApplication {
  id: string; firstName: string; lastName: string; email: string; phone: string; vehicle: string;
  dateOfBirth: string; hoursPerWeek: number; createdAt: string;
}
export interface PendingMerchant {
  id: string; name: string; type: string; legalName: string; legalAddress: string; registrationNo: string;
  vatId: string; contactEmail: string; contactPhone: string; createdAt: string;
}
export interface OnboardingCourier {
  id: string; firstName: string; lastName: string; email: string; vehicle: string; createdAt: string;
  passwordSet: boolean; ageCheckCertifiedAt: string | null;
}
export interface StaffMember {
  id: string; email: string; name: string; role: Role; disabledAt: string | null; lastLoginAt: string | null;
}
export interface AuditEntry {
  id: string; actorId: string | null; action: string; entityId: string; createdAt: string;
  metadata: { statusCode?: number } | null;
}
