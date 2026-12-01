import { type Money } from "./money.js";
import { haversineKm } from "./dispatch.js";
import { calculateVat, type VatCategory } from "./vat.js";

/**
 * Multi-store baskets: items from two shops in one delivery.
 *
 * Kept deliberately narrow — two stores, close together — because every extra
 * pickup lengthens how long the first shop's food sits in the bag. Dispatch needs
 * no special case: each store's part becomes a sub-order with its own pickup and
 * the SAME drop-off, and the insertion algorithm batches them onto one courier
 * while its ride-time limit protects the hot food.
 *
 * Each shop is a separate seller, so each issues its own invoice for its own
 * goods, and Liefero issues one for the delivery (§14 UStG). One combined receipt
 * cannot stand in for those.
 */

export const MAX_STORES = 2;
export const MAX_STORE_DISTANCE_KM = 1.5;
/** Added once per pickup beyond the first, gross cents. */
export const EXTRA_PICKUP_FEE: Money = 149;

export interface StoreRef {
  merchantId: string;
  type: string;
  latitude: number;
  longitude: number;
}

export type MultiStoreRejection = "TOO_MANY_STORES" | "STORES_TOO_FAR_APART";

export function validateStores(
  stores: StoreRef[],
): { ok: true } | { ok: false; reason: MultiStoreRejection; detail?: string } {
  if (stores.length > MAX_STORES) return { ok: false, reason: "TOO_MANY_STORES" };
  for (let i = 0; i < stores.length; i++) {
    for (let j = i + 1; j < stores.length; j++) {
      const km = haversineKm(stores[i]!, stores[j]!);
      if (km > MAX_STORE_DISTANCE_KM) {
        return { ok: false, reason: "STORES_TOO_FAR_APART", detail: `${km.toFixed(2)} km apart` };
      }
    }
  }
  return { ok: true };
}

export function multiStoreDeliveryFee(baseFee: Money, storeCount: number): Money {
  return baseFee + Math.max(0, storeCount - 1) * EXTRA_PICKUP_FEE;
}

/**
 * Order the pickups so hot food travels least.
 *
 * Ambient and chilled goods — groceries, pharmacy, retail — are collected first;
 * hot food last, so it goes from the counter to the door with nothing in
 * between. Within the same class, the store that will be ready first goes first.
 */
const HOT = new Set(["RESTAURANT", "CAFE"]);

export function pickupSequence<T extends StoreRef & { readyAt: number }>(stores: T[]): T[] {
  return [...stores].sort((a, b) => {
    const aHot = HOT.has(a.type) ? 1 : 0;
    const bHot = HOT.has(b.type) ? 1 : 0;
    if (aHot !== bHot) return aHot - bHot;
    return a.readyAt - b.readyAt;
  });
}

export interface StoreLines {
  merchantId: string;
  lines: { gross: Money; category: VatCategory }[];
  depositTotal: Money;
  /** This store's share of any goods discount. */
  discountShare: Money;
}

export interface Invoices {
  /** One per merchant, for their own goods only. */
  merchants: { merchantId: string; goodsGross: Money; vat: Record<string, Money> }[];
  /** Liefero's own invoice: delivery and service. */
  platform: { feesGross: Money; vat: Record<string, Money> };
}

export function splitInvoices(stores: StoreLines[], deliveryFee: Money, serviceFee: Money): Invoices {
  const merchants = stores.map((store) => {
    const vat = calculateVat({
      lines: store.lines,
      deliveryFee: 0,
      serviceFee: 0,
      depositTotal: store.depositTotal,
      discountTotal: store.discountShare,
      tipAmount: 0,
      deliveryTreatment: "SEPARATE_SUPPLY",
    });
    return {
      merchantId: store.merchantId,
      goodsGross: store.lines.reduce((s, l) => s + l.gross, 0) + store.depositTotal - store.discountShare,
      vat: vat.bySupplier.goods,
    };
  });

  const platformVat = calculateVat({
    lines: [],
    deliveryFee,
    serviceFee,
    depositTotal: 0,
    discountTotal: 0,
    tipAmount: 0,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });

  return {
    merchants,
    platform: { feesGross: deliveryFee + serviceFee, vat: platformVat.bySupplier.platform },
  };
}
