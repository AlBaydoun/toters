import { apportion, calculateVat, multiStore, type VatCategory } from "@liefero/shared";
import type { Prisma } from "@prisma/client";
import { restoreSpentCredit, type Tx } from "./ledger.js";
import { readGroupShares } from "./parties.js";

/**
 * Re-pricing an order after it has shrunk: substitutions removed items, or one
 * shop in a two-shop basket declined its part.
 *
 * One rule throughout: the customer never pays more because something went
 * wrong on our side. Fees can only go down, and credit that no longer has
 * anything to pay for goes back to the wallet.
 */

/**
 * Credit applied can never exceed what is left to pay. The excess returns to
 * the bucket it was spent from; the cap is a lifetime total per order, so
 * re-running this never restores twice.
 *
 * This was missing: when a substitution took an order below the credit spent
 * on it, the total clamped at zero and the difference was simply lost.
 */
export async function settleCredit(
  tx: Tx,
  order: { id: string; userId: string; creditApplied: number; groupShares?: Prisma.JsonValue | null },
  beforeCredit: number,
) {
  const newCredit = Math.min(order.creditApplied, Math.max(0, beforeCredit));
  // On a group order the credit belongs to several people and the order owner
  // is only one of them. Nothing is returned here; delivery settles each
  // person's credit against their own share of the final total.
  if (readGroupShares(order.groupShares)) return newCredit;
  if (newCredit < order.creditApplied) {
    const spent = await tx.creditEntry.aggregate({
      where: { orderId: order.id, userId: order.userId, reason: "SPEND" },
      _sum: { amount: true },
    });
    const spentTotal = -(spent._sum.amount ?? 0);
    await restoreSpentCredit(tx, order.userId, order.id, Math.max(0, spentTotal - newCredit));
  }
  return newCredit;
}

/**
 * One shop of a two-shop basket declined. Its lines come off, the extra
 * pickup fee goes, the other fees shrink with the basket (never grow), the
 * goods discount is kept up to what the remaining goods can carry, VAT and the
 * per-seller invoices are recomputed, and surplus credit is returned.
 *
 * Card money needs no action now: the hold stays, and capture at delivery
 * takes only the new, lower total — the rest of the hold is released then.
 */
export async function repriceWithoutShop(tx: Tx, orderId: string, merchantId: string) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: true },
  });

  await tx.orderItem.updateMany({ where: { orderId, merchantId }, data: { quantity: 0 } });
  const remaining = order.items.filter((i) => i.merchantId !== merchantId && i.quantity > 0);
  const stores = [...new Set(remaining.map((i) => i.merchantId!).filter(Boolean))];

  const itemsSubtotal = remaining.reduce((s, i) => s + i.lineTotal, 0);
  const depositTotal = remaining.reduce((s, i) => s + i.depositPerUnit * i.quantity, 0);
  // One extra-pickup fee less for every shop no longer on the route.
  const storesBefore = new Set(order.items.filter((i) => i.quantity > 0 && i.merchantId).map((i) => i.merchantId!)).size;
  const deliveryFee = Math.max(0, order.deliveryFee - multiStore.EXTRA_PICKUP_FEE * Math.max(0, storesBefore - stores.length));
  const serviceFee = order.itemsSubtotal > 0 ? Math.min(order.serviceFee, Math.round((order.serviceFee * itemsSubtotal) / order.itemsSubtotal)) : 0;
  const discountTotal = Math.min(order.discountTotal, itemsSubtotal + depositTotal);

  const vat = calculateVat({
    lines: remaining.map((i) => ({ gross: i.lineTotal, category: i.vatCategory as VatCategory })),
    deliveryFee,
    serviceFee,
    depositTotal,
    discountTotal,
    tipAmount: order.tipAmount,
    deliveryTreatment: "SEPARATE_SUPPLY",
  });

  const goodsOf = (id: string) => remaining.filter((i) => i.merchantId === id).reduce((s, i) => s + i.lineTotal, 0);
  const discounts = apportion(discountTotal, stores.map(goodsOf));
  const invoiceSplit = multiStore.splitInvoices(
    stores.map((id, k) => {
      const mine = remaining.filter((i) => i.merchantId === id);
      return {
        merchantId: id,
        lines: mine.map((i) => ({ gross: i.lineTotal, category: i.vatCategory as VatCategory })),
        depositTotal: mine.reduce((s, i) => s + i.depositPerUnit * i.quantity, 0),
        discountShare: discounts[k] ?? 0,
      };
    }),
    deliveryFee,
    serviceFee,
  );

  const beforeCredit = itemsSubtotal + depositTotal + deliveryFee + serviceFee - discountTotal;
  const creditApplied = await settleCredit(tx, order, beforeCredit);

  return tx.order.update({
    where: { id: orderId },
    data: {
      itemsSubtotal,
      depositTotal,
      deliveryFee,
      serviceFee,
      discountTotal,
      creditApplied,
      vatBreakdown: vat.breakdown,
      invoiceSplit: invoiceSplit as never,
      grandTotal: beforeCredit - creditApplied + order.tipAmount,
    },
  });
}
