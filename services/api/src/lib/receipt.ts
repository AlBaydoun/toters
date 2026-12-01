import { calculateVat, deliveryTreatmentFor, formatEur, multiStore, type VatCategory } from "@liefero/shared";
import { env } from "./env.js";
import { esc } from "./mailer.js";

/**
 * The receipt for a delivered order, as the invoices §14 UStG requires.
 *
 * Each supplier invoices its own supply. On a marketplace order that is two
 * documents in one email: the shop's invoice for the goods — issued by Liefero
 * in the shop's name and for its account (§14(2) sentence 4 UStG) — and
 * Liefero's own invoice for delivery and service. A dark-store order is one
 * invoice, Liefero's, because Liefero sold everything.
 *
 * Wallet credit is shown as a way of paying, not as a discount: it is a
 * multi-purpose voucher, so VAT is due on the full price (§3(15) UStG).
 * The tip is listed separately; it is passed to the courier in full and is not
 * consideration for any supply.
 *
 * Everything is recomputed from the stored order with the same VAT function
 * that priced it, so a receipt requested later is identical to the first.
 */

export interface ReceiptOrder {
  reference: string;
  deliveredAt: Date | null;
  createdAt: Date;
  multiStore: boolean;
  itemsSubtotal: number;
  deliveryFee: number;
  serviceFee: number;
  depositTotal: number;
  discountTotal: number;
  creditApplied: number;
  tipAmount: number;
  grandTotal: number;
  invoiceSplit: unknown;
  items: { merchantId: string | null; nameSnapshot: string; quantity: number; lineTotal: number; vatCategory: string }[];
  merchant: { id: string; type: string; legalName: string; legalAddress: string; vatId: string | null } | null;
  fulfilmentMerchants: { id: string; legalName: string; legalAddress: string; vatId: string | null }[];
  cardPaid: number;
}

interface Invoice {
  number: string;
  issuer: string;
  issuerAddress: string;
  issuerVatId: string | null;
  onBehalfOf: string | null;
  lines: { description: string; quantity: number; gross: number }[];
  gross: number;
  vat: Record<string, number>;
}

const rateLabel = (bps: string) => `${Number(bps) / 100} %`;

export function buildInvoices(order: ReceiptOrder): Invoice[] {
  const platform = {
    issuer: env.LEGAL_ENTITY_NAME,
    issuerAddress: env.LEGAL_ENTITY_ADDRESS,
    issuerVatId: env.LEGAL_ENTITY_VAT_ID,
  };
  const goodsLines = (merchantId: string | null) =>
    order.items
      .filter((i) => i.quantity > 0 && (merchantId == null || i.merchantId == null || i.merchantId === merchantId))
      .map((i) => ({ description: i.nameSnapshot, quantity: i.quantity, gross: i.lineTotal }));
  const feeLines = [
    ...(order.deliveryFee > 0 ? [{ description: "Liefergebühr", quantity: 1, gross: order.deliveryFee }] : []),
    ...(order.serviceFee > 0 ? [{ description: "Servicegebühr", quantity: 1, gross: order.serviceFee }] : []),
  ];

  if (order.multiStore) {
    const split = order.invoiceSplit as multiStore.Invoices;
    const shops = split.merchants.map((m, k): Invoice => {
      const shop = order.fulfilmentMerchants.find((f) => f.id === m.merchantId);
      return {
        number: `${order.reference}-W${k + 1}`,
        issuer: shop?.legalName ?? "Händler",
        issuerAddress: shop?.legalAddress ?? "",
        issuerVatId: shop?.vatId ?? null,
        onBehalfOf: env.LEGAL_ENTITY_NAME,
        lines: goodsLines(m.merchantId),
        gross: m.goodsGross,
        vat: m.vat,
      };
    });
    return [
      ...shops,
      { number: `${order.reference}-L`, ...platform, onBehalfOf: null, lines: feeLines, gross: split.platform.feesGross, vat: split.platform.vat },
    ];
  }

  const treatment = order.merchant ? deliveryTreatmentFor(order.merchant.type) : "SEPARATE_SUPPLY";
  const vat = calculateVat({
    lines: order.items.filter((i) => i.quantity > 0).map((i) => ({ gross: i.lineTotal, category: i.vatCategory as VatCategory })),
    deliveryFee: order.deliveryFee,
    serviceFee: order.serviceFee,
    depositTotal: order.depositTotal,
    discountTotal: order.discountTotal,
    tipAmount: order.tipAmount,
    deliveryTreatment: treatment,
  });
  const goodsGross = order.itemsSubtotal + order.depositTotal - order.discountTotal;
  const deposit = order.depositTotal > 0 ? [{ description: "Pfand", quantity: 1, gross: order.depositTotal }] : [];
  const discount = order.discountTotal > 0 ? [{ description: "Rabatt", quantity: 1, gross: -order.discountTotal }] : [];

  if (treatment === "ANCILLARY_TO_GOODS" || !order.merchant) {
    // Liefero sold the goods and the delivery: one invoice.
    return [{
      number: `${order.reference}-L`, ...platform, onBehalfOf: null,
      lines: [...goodsLines(null), ...deposit, ...discount, ...feeLines],
      gross: goodsGross + order.deliveryFee + order.serviceFee,
      vat: vat.breakdown,
    }];
  }
  return [
    {
      number: `${order.reference}-W1`,
      issuer: order.merchant.legalName,
      issuerAddress: order.merchant.legalAddress,
      issuerVatId: order.merchant.vatId,
      onBehalfOf: env.LEGAL_ENTITY_NAME,
      lines: [...goodsLines(null), ...deposit, ...discount],
      gross: goodsGross,
      vat: vat.bySupplier.goods,
    },
    {
      number: `${order.reference}-L`, ...platform, onBehalfOf: null,
      lines: feeLines,
      gross: order.deliveryFee + order.serviceFee,
      vat: vat.bySupplier.platform,
    },
  ];
}

export function renderReceipt(order: ReceiptOrder) {
  const invoices = buildInvoices(order);
  const date = (order.deliveredAt ?? order.createdAt).toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
  const payments = [
    ...(order.cardPaid > 0 ? [`Kartenzahlung: ${formatEur(order.cardPaid)}`] : []),
    ...(order.creditApplied > 0 ? [`Guthaben: ${formatEur(order.creditApplied)}`] : []),
    ...(order.cardPaid === 0 && order.creditApplied === 0 && order.grandTotal > 0 ? [`Barzahlung: ${formatEur(order.grandTotal)}`] : []),
  ];

  const textBlocks = invoices.map((inv) => [
    `Rechnung ${inv.number} vom ${date}`,
    `${inv.issuer}, ${inv.issuerAddress}${inv.issuerVatId ? `, USt-IdNr. ${inv.issuerVatId}` : ""}`,
    ...(inv.onBehalfOf ? [`Ausgestellt von ${inv.onBehalfOf} im Namen und für Rechnung von ${inv.issuer}.`] : []),
    ...inv.lines.map((l) => `  ${l.quantity}× ${l.description}  ${formatEur(l.gross)}`),
    `  Summe (brutto): ${formatEur(inv.gross)}`,
    ...Object.entries(inv.vat).filter(([, v]) => v !== 0).map(([bps, v]) => `  darin USt. ${rateLabel(bps)}: ${formatEur(v)}`),
  ].join("\n"));

  const text = [
    `Danke für deine Bestellung ${order.reference}.`,
    "",
    ...textBlocks.flatMap((b) => [b, ""]),
    ...(order.tipAmount > 0 ? [`Trinkgeld für den Kurier: ${formatEur(order.tipAmount)} (geht vollständig an den Kurier, nicht umsatzsteuerbar)`, ""] : []),
    `Gesamt bezahlt: ${formatEur(order.grandTotal + order.creditApplied)}`,
    ...payments.map((p) => `  ${p}`),
    "",
    `Fragen? ${env.SUPPORT_EMAIL}`,
  ].join("\n");

  const html = `<!doctype html><html lang="de"><body style="font-family:system-ui,sans-serif;color:#14201B;max-width:560px">
<h1 style="font-size:20px">Danke für deine Bestellung ${esc(order.reference)}</h1>
${invoices.map((inv) => `<section style="border:1px solid #E3E6E2;border-radius:8px;padding:12px;margin:12px 0">
<h2 style="font-size:16px;margin:0 0 4px">Rechnung ${esc(inv.number)} vom ${esc(date)}</h2>
<p style="margin:0;color:#5F6B65;font-size:13px">${esc(inv.issuer)}, ${esc(inv.issuerAddress)}${inv.issuerVatId ? `, USt-IdNr. ${esc(inv.issuerVatId)}` : ""}</p>
${inv.onBehalfOf ? `<p style="margin:4px 0 0;color:#5F6B65;font-size:13px">Ausgestellt von ${esc(inv.onBehalfOf)} im Namen und für Rechnung von ${esc(inv.issuer)}.</p>` : ""}
<table style="width:100%;margin-top:8px;font-size:14px">${inv.lines.map((l) => `<tr><td>${esc(l.quantity)}× ${esc(l.description)}</td><td style="text-align:right">${esc(formatEur(l.gross))}</td></tr>`).join("")}
<tr><td><strong>Summe (brutto)</strong></td><td style="text-align:right"><strong>${esc(formatEur(inv.gross))}</strong></td></tr>
${Object.entries(inv.vat).filter(([, v]) => v !== 0).map(([bps, v]) => `<tr><td style="color:#5F6B65">darin USt. ${esc(rateLabel(bps))}</td><td style="text-align:right;color:#5F6B65">${esc(formatEur(v))}</td></tr>`).join("")}
</table></section>`).join("\n")}
${order.tipAmount > 0 ? `<p>Trinkgeld für den Kurier: ${esc(formatEur(order.tipAmount))} — geht vollständig an den Kurier, nicht umsatzsteuerbar.</p>` : ""}
<p><strong>Gesamt bezahlt: ${esc(formatEur(order.grandTotal + order.creditApplied))}</strong><br>${payments.map(esc).join("<br>")}</p>
<p style="color:#5F6B65;font-size:13px">Fragen? ${esc(env.SUPPORT_EMAIL)}</p>
</body></html>`;

  return { subject: `Deine Rechnung zu Bestellung ${order.reference}`, text, html, invoices };
}
