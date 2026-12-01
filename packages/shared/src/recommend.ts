/**
 * Recommendations: "order again", "your usual", "popular near you".
 *
 * Two legal constraints shape this more than any modelling choice:
 *
 *  - DSA Art. 27: an online platform must say, in plain language, what drives
 *    its recommendations, and let people change it. Every item here carries the
 *    reason it is shown, and the API states the main parameters.
 *  - GDPR Art. 21: recommendations from someone's own order history rest on
 *    legitimate interest, so they have a right to object. With personalisation
 *    off, only the non-personal "popular near you" list is produced — from
 *    everyone's orders in aggregate, nothing about this person.
 *
 * The model is deliberately simple and explainable: purchase counts with an
 * exponential recency decay. Something ordered every week ranks above something
 * ordered once, and something ordered weekly last year fades rather than
 * haunting the screen forever.
 */

export const HALF_LIFE_DAYS = 30;
const DAY = 86_400_000;

export function recencyWeight(ageMs: number, halfLifeDays = HALF_LIFE_DAYS): number {
  return Math.pow(0.5, Math.max(0, ageMs) / (halfLifeDays * DAY));
}

export interface Purchase {
  productId: string;
  merchantId: string;
  orderId: string;
  /** Epoch ms of delivery. */
  at: number;
}

export interface Available {
  productId: string;
  merchantId: string;
}

export type Reason =
  | { kind: "ORDERED_BEFORE"; times: number }
  | { kind: "FROM_YOUR_STORE"; merchantId: string }
  | { kind: "POPULAR_NEARBY"; orders: number };

export interface Recommended {
  productId: string;
  merchantId: string;
  score: number;
  reason: Reason;
}

export interface RecommendInput {
  history: Purchase[];
  /** Products sellable right now from stores that deliver to the customer. */
  available: Available[];
  /** Order counts per product in the customer's zone, last 30 days, everyone. */
  popularity: { productId: string; merchantId: string; orders: number }[];
  personalised: boolean;
  now: number;
  limit?: number;
}

export interface Recommendations {
  orderAgain: Recommended[];
  popularNearby: Recommended[];
  /** Merchants to reorder from, most-used first. */
  yourStores: { merchantId: string; score: number }[];
}

export function recommend(input: RecommendInput): Recommendations {
  const limit = input.limit ?? 12;
  const sellable = new Set(input.available.map((a) => `${a.merchantId}:${a.productId}`));
  const isSellable = (merchantId: string, productId: string) => sellable.has(`${merchantId}:${productId}`);

  const orderAgain: Recommended[] = [];
  const yourStores: { merchantId: string; score: number }[] = [];
  const bought = new Set<string>();

  if (input.personalised) {
    // Count each product once per order: three bottles in one basket is one
    // decision, not three.
    const perProduct = new Map<string, { merchantId: string; score: number; orders: Set<string> }>();
    const perStore = new Map<string, number>();
    for (const p of input.history) {
      const w = recencyWeight(input.now - p.at);
      const key = `${p.merchantId}:${p.productId}`;
      const entry = perProduct.get(key) ?? { merchantId: p.merchantId, score: 0, orders: new Set<string>() };
      if (!entry.orders.has(p.orderId)) {
        entry.orders.add(p.orderId);
        entry.score += w;
      }
      perProduct.set(key, entry);
      perStore.set(p.merchantId, (perStore.get(p.merchantId) ?? 0) + w);
      bought.add(p.productId);
    }

    for (const [key, entry] of perProduct) {
      const productId = key.slice(entry.merchantId.length + 1);
      if (!isSellable(entry.merchantId, productId)) continue;
      orderAgain.push({
        productId,
        merchantId: entry.merchantId,
        score: round(entry.score),
        reason: { kind: "ORDERED_BEFORE", times: entry.orders.size },
      });
    }
    orderAgain.sort((a, b) => b.score - a.score || a.productId.localeCompare(b.productId));

    for (const [merchantId, score] of perStore) yourStores.push({ merchantId, score: round(score) });
    yourStores.sort((a, b) => b.score - a.score);
  }

  // Popular near you leaves out what the customer already buys — they know
  // about it — but only when personalised; otherwise nothing about them is used.
  const popularNearby = input.popularity
    .filter((p) => isSellable(p.merchantId, p.productId))
    .filter((p) => !(input.personalised && bought.has(p.productId)))
    .sort((a, b) => b.orders - a.orders || a.productId.localeCompare(b.productId))
    .slice(0, limit)
    .map((p) => ({
      productId: p.productId,
      merchantId: p.merchantId,
      score: p.orders,
      reason: { kind: "POPULAR_NEARBY", orders: p.orders } as Reason,
    }));

  return { orderAgain: orderAgain.slice(0, limit), popularNearby, yourStores: yourStores.slice(0, 6) };
}

/** Plain-language reason, shown under each recommendation. */
export function explainReason(reason: Reason): string {
  switch (reason.kind) {
    case "ORDERED_BEFORE":
      return reason.times === 1 ? "Hast du schon einmal bestellt" : `Hast du schon ${reason.times}× bestellt`;
    case "FROM_YOUR_STORE":
      return "Aus einem Geschäft, bei dem du oft bestellst";
    case "POPULAR_NEARBY":
      return "Oft bestellt in deiner Nähe";
  }
}

/** The DSA Art. 27 statement of main parameters, shown with the settings switch. */
export const MAIN_PARAMETERS =
  "Wir empfehlen Produkte danach, was du früher bestellt hast (häufiger und kürzlich Bestelltes zuerst) " +
  "und was in deiner Gegend in den letzten 30 Tagen oft bestellt wurde. Es wird nur angezeigt, was gerade " +
  "lieferbar ist. Bezahlte Platzierungen fließen nicht ein. Du kannst die persönliche Auswertung " +
  "deiner Bestellungen jederzeit ausschalten; dann siehst du nur, was in deiner Nähe beliebt ist.";

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
