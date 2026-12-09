# EU / German compliance: the rules encoded in this codebase

Compliance here is not a legal appendix — most of these rules are *code*, and the file
that implements each one is named. This is engineering guidance, not legal advice; have
a German `Rechtsanwalt` review before launch.

---

## 1. VAT (`Umsatzsteuer`) — `packages/shared/src/vat.ts`

German rates that apply to this business:

| Supply | Rate | Note |
|---|---|---|
| Food delivered to the customer (`Lieferung von Speisen`) | **7 %** | Delivery, not on-premise service |
| Beverages (soft drinks, beer, wine, spirits, mineral water) | **19 %** | Milk-based drinks are 7 % |
| Prepared hot food, delivered | **7 %** | The 19 % restaurant rate applies to *on-premise* service, which we never do |
| Non-food retail, electronics | **19 %** | |
| Most groceries (staples) | **7 %** | Luxury items (caviar, lobster) are 19 % |
| Delivery fee | **depends on who sells the goods** | See below |
| Service fee | **19 %** | |
| Pfand (deposit) | **19 %** | |
| Tip to courier | **outside scope** | Not consideration for a supply by us |

### The delivery fee is the subtle one

Whether the delivery fee is ancillary to the goods depends on **who supplies the
goods**, and an earlier version of this doc got that wrong for most of our orders.

- **Our own dark store** (`ANCILLARY_TO_GOODS`). Liefero sells the goods and
  delivers them, so the delivery is a `Nebenleistung` (ancillary supply) to the
  goods. It **follows the VAT rate of the main supply** rather than carrying a fixed
  19 %. For a mixed basket (7 % groceries + 19 % beer) the fee is **apportioned pro
  rata across the rate buckets** by net line value.
- **Marketplace orders** (`SEPARATE_SUPPLY`): a restaurant or shop sells the goods,
  and Liefero sells the delivery. That is two suppliers making two supplies. A
  supply cannot be ancillary to *someone else's* supply, so our delivery and service
  fees are our own **standard-rated 19 %** service, whatever the food is rated at.
  Apportioning them to 7 % would under-declare our VAT on every restaurant order.
- **Multi-store baskets** always use `SEPARATE_SUPPLY`. With two sellers the
  delivery cannot be ancillary to either one's goods.

`calculateVat()` takes the treatment explicitly (`deliveryTreatmentFor(merchantType)`
picks it) and returns both a per-rate breakdown, so the invoice can show `USt. 7 %`
and `USt. 19 %` as separate lines as §14 UStG requires, and a `bySupplier` split:
the merchant's VAT on goods and Liefero's VAT on fees. Those go on **separate
invoices**, because each supplier invoices its own supply. A multi-store order
stores one invoice per shop plus Liefero's (`Order.invoiceSplit`), and they add up
to the amount charged; an integration test checks this.

Tips are excluded from the taxable base before apportionment.

### Cross-border (rest of EU)

Once we sell into other member states, B2C distance sales past the €10,000 EU-wide
threshold require **OSS (One-Stop-Shop)** registration and charging *destination-country*
VAT. The `VatProfile` abstraction is keyed by country for this reason — Germany is
implemented, other countries slot in without touching call sites.

---

## 2. Price display — `PAngV` (Preisangabenverordnung)

- **All consumer prices are gross** (VAT included). There is no "+ VAT" in a B2C flow.
  Enforced by storing every amount as gross cents and never exposing a net price to the
  customer app.
- **`Grundpreis` (unit price)** is mandatory for goods sold by weight/volume — the
  price per kg / per litre must be shown *next to* the selling price. `Product` carries
  `basePriceAmount` + `basePriceUnit`, and `formatUnitPrice()` renders it.
- Total price including all mandatory fees must be visible **before** the customer
  commits.

## 3. Food information — `LMIV` (EU 1169/2011) + `LMIDV`

For distance selling, mandatory food information must be available **before the order is
concluded** *and* again **at the moment of delivery** — free of charge, both times.

- The 14 EU allergens are an enum (`Allergen`), not free text, so they are filterable
  and translatable.
- German additive declarations (`Zusatzstoffe` — e.g. *mit Farbstoff*, *mit Konservierungsstoff*)
  are a second enum.
- `POST /checkout` **rejects** a basket containing a food product with
  `allergenDataComplete = false`. This is deliberately a hard block: it is cheaper to
  lose the order than to take a `Bußgeld`.
- Allergen data is re-sent in the delivery confirmation payload to satisfy the
  at-delivery limb.

## 4. Deposits — `Pfand` (VerpackG)

- One-way containers €0.25; reusable €0.08–€0.15 depending on type.
- Modelled as a **separate order line**, never folded into item price, because it is
  not discountable and must be separately visible.
- Promotions explicitly exclude `DEPOSIT` lines from their discount base.
- Operating the platform also requires **LUCID registration** with the
  `Zentrale Stelle Verpackungsregister` for any packaging we put into circulation, plus a
  dual-system contract. That is an ops task, tracked in the launch checklist.

## 5. Age-restricted goods — `JuSchG`

| Category | Minimum age |
|---|---|
| Beer, wine, sparkling wine | 16 |
| Spirits, alcopops | 18 |
| Tobacco / vapes | 18 |

- `Product.minimumAge` drives an order-level `requiredAge = max(items)`.
- The courier app forces an **ID check step** before completion on such orders; the
  courier records only *verified yes/no* and the document type — **never** the document
  number or a scan. That is data minimisation under Art. 5(1)(c) GDPR.
- Failed check → order returns to store, customer charged per the cancellation tier.

## 6. GDPR

| Requirement | Where it lives |
|---|---|
| Lawful basis per purpose | `ConsentRecord` + a documented processing register |
| Consent for marketing, granular and withdrawable | `POST /me/consents` |
| Right of access (Art. 15) / portability (Art. 20) | `POST /me/data-requests` → JSON export |
| Right to erasure (Art. 17) | Same endpoint; performs **anonymisation**, not deletion, on records under a statutory retention duty |
| Storage limitation | `retention.ts` — orders 10 years (§147 AO tax retention), location traces 30 days, OTP challenges 15 minutes |
| Data minimisation on location | Courier GPS retained at full resolution only while a delivery is active, then downsampled |
| EU data residency | `DATA_REGION` pinned; PSP, geocoder, routing and push providers all EU-hosted or SCC-covered |
| Records of processing (Art. 30) | `docs/` — to be maintained by the DPO |

**The tension to be aware of:** §147 AO requires invoice retention for 10 years, which
*overrides* an erasure request for the order record. The implementation anonymises the
customer link and keeps the financial record. Erasure requests must not silently
half-succeed — the export tells the user exactly what was kept and why.

## 7. Platform regulation

- **DSA** — we are an online marketplace, so trader traceability (Art. 30) applies:
  every merchant must supply legal name, address, `Handelsregister` number, VAT ID and a
  contactable representative *before* going live. These are non-nullable on `Merchant`.
  Also required: notice-and-action reporting and a statement-of-reasons flow.
- **P2B Regulation (2019/1150)** — merchant-facing ranking must be explainable. Our
  ranking inputs are recorded per-impression in `ranking.ts` and disclosed in the
  merchant T&Cs. Paid placement must be labelled as advertising.
- **Right of withdrawal** — §312g(2) BGB exempts perishables and made-to-order food, but
  **the exemption still has to be disclosed**. Checkout selects the correct notice from
  the basket composition; non-perishable retail items keep the full 14-day right.
- **Impressum** (§5 DDG) and a `Datenschutzerklärung` are mandatory on the site and
  reachable from the app.

## 8. Labour — the one that changes the schema

The **EU Platform Work Directive (2024/2831)** introduces a rebuttable presumption of
employment for platform workers, with member-state transposition due by December 2026.
Germany's `Scheinselbstständigkeit` doctrine already made contractor fleets risky, and
the incumbents (Lieferando, Flink) run **employed** riders.

We therefore model couriers as employees from day one:

- `Courier` has an employment type, contracted weekly hours, and a payroll reference.
- `CourierShift` records actual worked time — required by the ECJ *CCOO* ruling and
  §16(2) ArbZG, and now by the German time-recording obligation.
- **Minimum wage floor is enforced in code**, not in a spreadsheet: `enforceWageFloor()`
  compares per-shift earnings (base + per-drop + tips excluded) against
  `hours × statutory minimum` and books a top-up if short. The statutory rate is a dated
  table in `wage.ts` — €12.82 (2025), €13.90 (2026), €14.60 (2027) — so historical
  shifts recompute correctly.
- Working-time guards: max 8h/day extendable to 10h, 11h rest between shifts, break
  rules at 6h and 9h. `validateShift()` refuses non-compliant rosters.
- **Algorithmic management transparency** (Directive Art. 6–11): couriers get an
  explanation of assignment decisions and a human-review path for any automated
  deactivation. `Assignment.reasonCodes` exists to make that answerable.

## 9. The wallet — the one that could make us a bank

**This is the highest-consequence item in this document.** Holding customer funds
that can be spent is, by default, **issuing electronic money**. In Germany that
requires a BaFin licence under the **ZAG (Zahlungsdiensteaufsichtsgesetz)**, and
operating without one is a **criminal offence under §63 ZAG** — not a fine, a
prosecution.

What keeps the wallet legal is the **limited network exception**
(§2 Abs. 1 Nr. 10 ZAG, transposing PSD2 Art. 3(k)): a balance spendable only on
the issuer's own goods and services is not e-money.

Three properties preserve that exemption, and all three are enforced in
`packages/shared/src/wallet.ts` and `services/api/src/modules/wallet.ts`:

1. **Spendable only on our own orders.** There is deliberately no
   withdraw-to-bank endpoint and no user-to-user transfer. Redeemability for cash
   at par on demand is the defining characteristic of e-money — building either
   would forfeit the exemption immediately.
2. **Purchased balance is tracked separately from granted balance.**
   - `PURCHASED` — money the customer paid. Refundable to their original payment
     method, because that is consumer protection, not cash redemption.
   - `GRANTED` — cashback, top-up bonuses, goodwill. Never refundable as money.
     Paying it out would convert a marketing accrual into cash redemption.
   The split is a schema-level decision (`BalanceBucket`), not a report.
3. **Volume is monitored.** Exceeding **€1,000,000 over twelve months** under the
   exception triggers a **notification duty to BaFin (§2 Abs. 2 ZAG)**.
   `assessZagThreshold()` warns at 80% of that, because a BaFin notification is
   not a same-week task. `GET /admin/wallet/zag-status` reports it.

Spend order matters too: **granted balance drains before purchased**, because
granted balance expires and purchased does not. Spending the customer's own money
first while their cashback quietly expired would be indefensible, and in a
dispute it would look exactly as bad as it is.

Other wallet points:

- **VAT.** The balance is a **multi-purpose voucher** (`Mehrzweckgutschein`,
  §3 Abs. 15 UStG) — spendable across baskets carrying different rates, so the
  rate is not fixed at issue. VAT falls on **redemption**, not on top-up. Selling
  balance therefore books no output VAT; the sale is recognised when the balance
  is spent on goods.
- **Accounting.** Purchased balance is a liability (deferred revenue), not
  revenue. Granted balance is a marketing accrual. Conflating them overstates
  revenue and is the kind of error that surfaces at audit.
- **SCA.** A top-up is a card payment. PSD2 applies unchanged.
- **Balance cap.** €500 per wallet. Partly product sense, partly risk: a large
  stored balance makes the account a target and makes us look more like a bank.

### Tips

Tips can be added up to 48 hours after delivery. Two rules:

- **100% to the courier**, stated in the UI. Anything else needs disclosing, and
  skimming tips is both a trust catastrophe and, if undisclosed, a UWG problem.
- **Never funded from wallet balance.** A tip paid out of cashback we granted
  would mean paying the courier from our own marketing budget while the customer
  takes the credit for it.

## 10. Payments — PSD2

- **SCA / 3-D Secure** is mandatory for consumer card payments. We authorise at order
  placement and capture at delivery; if the authorisation expires or the captured amount
  exceeds the authorised amount (basket adjusted by substitutions), the flow re-triggers
  SCA rather than silently over-capturing.
- Rails to support for Germany, in rough order of importance: **SEPA Direct Debit
  (Lastschrift)**, **PayPal**, cards, **Klarna**, Apple/Google Pay, and **cash on
  delivery** — cash remains meaningfully used in Germany and is a real acquisition lever.
- SEPA mandates require pre-notification and carry an 8-week no-questions chargeback
  window; the ledger must hold a reserve against that.

---

## 11. Subscriptions — Liefero Plus (`subscription.ts`, `modules/subscriptions.ts`)

| Rule | Source | How it is enforced |
|---|---|---|
| The order button must say *zahlungspflichtig* | §312j(3) BGB | `SUBSCRIBE_BUTTON_LABEL = "Zahlungspflichtig abonnieren"`; the app uses it verbatim. Softer wording makes the contract voidable. |
| Cancellation button, always reachable, one confirmation | §312k BGB | "Verträge hier kündigen" → one screen → "Jetzt kündigen". There is no retention offer in between. The cancel page is looked up by **contract**, not by benefits, so it stays reachable after a failed payment. Confirmation states when the notice arrived and when it takes effect. |
| Initial term ≤ 24 months; after it, monthly-cancellable with ≤ 1 month notice | §309 Nr. 9 BGB | `assertPlanCompliant()` runs over every plan at startup. |
| Withdrawal within 14 days; pro-rata charge only with an express request to start early | §356(4), §357a(2) BGB | A separate, recorded `consentToImmediateStart` switch, off by default. Without it a withdrawal refunds in full. |
| Refunds to the original payment method | §357(3) BGB | Withdrawal refunds go through the PSP, never to wallet credit. |

Commercial rules that sit next to the legal ones:
- **One free trial per customer.** The trial is stored on the subscription
  (`trialDays`), and only a first subscription gets the plan's trial. Otherwise
  cancel-and-resubscribe would be a permanently free plan.
- **Dunning.** A failed renewal is retried on days 1, 3 and 6. Benefits continue
  for a 7-day grace week, and then the subscription ends for non-payment. Before
  this, a failed renewal kept the benefits running forever.
- **Honest savings.** The savings report shows what Plus saved minus what it
  cost, even when the result is negative.

## 12. Referrals, group orders, recurring orders

- **Referral rewards are granted credit**, so they can be spent but never paid
  out. That keeps them inside the ZAG limited-network exception (§9). Neither side
  is paid at signup. The friend is rewarded on delivery of a first order ≥ €15. The
  referrer is rewarded after that order has gone 7 days without a refund, has
  passed the identity checks, and is within a monthly cap. The conditions are
  shown in full on the invite screen, which helps with UWG transparency for
  promotional offers.
- **Group orders: each participant pays the platform for their own share.**
  Participants never pay the host. If they did, we would be moving money between
  users, which is a payment service under the ZAG and would put the whole wallet
  exemption at risk. Each share is a separate authorisation on one order, and
  delivery capture is split across them in proportion. Age checks are per
  participant, for their own items. Wallet credit follows the same rule; see
  section 17.
- **Recurring orders** are priced fresh at each run and never charged above the
  ceiling the customer set. Above it, they are asked instead, which mirrors the
  over-capture rule in §10. A reminder goes out a day before each run; that is
  the SEPA pre-notification requirement and good practice for cards too. Runs
  are authorised off-session, as merchant-initiated transactions. If the bank
  asks for SCA, the hold is released, never left pending.

## 13. Money integrity — what the tests guarantee

Every movement of wallet credit goes through one ledger (`lib/ledger.ts`), and
every order that is not fulfilled is unwound by one function
(`lib/settlement.ts`). This came out of a confirmed bug: cashback raised the total
balance but not its buckets, so a credit discount at checkout deducted nothing and
could be reused indefinitely. The integration suite now checks against a real
Postgres that:

- a credit discount deducts exactly the credit, inside the order's transaction;
- two concurrent spends cannot both use the same balance;
- a free cancellation releases the card hold and restores only the credit that
  was spent, without turning card money into credit;
- a goods-only cancellation captures the goods from the card;
- an unwind that runs twice restores credit once;
- refunds are staff-only, capped at what was paid, and go back to the bucket
  the money came from.

## 14. Search, recommendations, support, receipts, onboarding

- **Recommendations: DSA Art. 27 and GDPR Art. 21.** Every recommended item
  carries the reason it is shown ("Hast du schon 3× bestellt", "Oft bestellt in
  deiner Nähe"). The main parameters are stated in plain language next to the
  switch (`recommendations.MAIN_PARAMETERS`), and paid placement does not affect
  them. Recommendations drawn from someone's own order history rely on
  legitimate interest, so the customer can object with one switch. With it off,
  only an aggregate "popular near you" list is shown, built from nothing about
  them.
- **Faulty goods: money back, not credit only (§437, §439, §346 BGB).** When a
  customer reports a missing, wrong or damaged item, they choose between a
  refund to how they paid and wallet credit. Both are offered with equal
  weight. Many delivery apps refund as credit only; in Germany that term would
  not hold up against a consumer. The 48-hour reporting window is for the in-app
  self-service path only; the app says the legal rights are unaffected. Claims
  up to €15 that are plausible (counted, risk-checked, at most two in 30 days)
  are refunded immediately. Larger ones go to a person, with a 48-hour answer
  promise that the staff queue is sorted by. A declined claim must give the
  customer a reason.
- **Receipts (§14 UStG, §33 UStDV).** Each supplier invoices its own supply.
  A restaurant order produces two documents in one email: the restaurant's
  invoice for the food, issued by Liefero in its name and for its account
  (§14(2) sentence 4 UStG), and Liefero's own invoice for the fees. Wallet credit
  is shown as a means of payment, because it is a multi-purpose voucher and VAT
  is due on the full price. Tips are listed separately as non-taxable. The same
  invoices are available in the app for customers without an email address.
- **The §312k cancellation confirmation is now emailed** (a durable medium),
  stating the contract, when the notice arrived and when it takes effect.
- **Delivery instructions and JuSchG.** "Leave at the door" is refused for
  age-restricted orders, which must be handed to a person whose ID was checked,
  and for cash orders. The free-text note is deleted after 90 days, like chat.
- **Shop applications: DSA Art. 30.** The form collects the trader's name,
  legal form, register and VAT numbers, address and contact details, plus the
  self-certification required by Art. 30(1)(e). An approved shop is created as
  PENDING_VERIFICATION and cannot sell until ops has verified its identity
  document and payout account; those are not collected through a public form.
- **Courier applications: §26 BDSG.** These are job applications, so the form
  asks only for what hiring needs. Applicants must be 18 or over, because
  couriers check IDs for alcohol and the Youth Employment Protection Act
  (JArbSchG) would otherwise apply. Rejected applications are deleted after six
  months, long enough to answer a discrimination claim under the General Equal
  Treatment Act (AGG). Right-to-work documents are checked when the contract is
  signed.
- **Removing a saved card** detaches it at the PSP and clears our token. The row
  is kept because past payments refer to it, and the fingerprint stays for
  shared-card fraud checks.
- **The retention sweep now actually runs, daily.** It had been written but
  never scheduled, so none of the deadlines in this document were being met.

## 15. Staff access, sign-in codes, push

- **Staff accounts (GDPR Art. 32, security of processing).** Staff can refund
  money, read customers' problem reports and let traders sell, so:
  - every sign-in needs the password plus a TOTP code from an authenticator
    app (RFC 6238, tested against the RFC's own vectors), and a code cannot
    be used twice;
  - five failed attempts lock the account for 15 minutes;
  - access is role-based (OWNER, OPS, SUPPORT), and the role and active
    status are re-read on every request, so disabling someone takes effect
    immediately rather than when their token expires;
  - every staff request, reads included, is written to the audit log (who,
    what, which record, outcome). Accountability under Art. 5(2) covers who
    looked at personal data, not only who changed it;
  - sessions in the admin console end when the tab closes.
- **Shops go live only after verification (DSA Art. 30(2)).** A staff member
  confirms that the identity document, trade register entry and payout
  account were checked; the confirmation is recorded under their name.
- **Sign-in codes are delivered.** Email goes through the mailer, SMS through
  seven.io, a German provider processing in the EU. Requests are limited per
  network address and per destination (three per 15 minutes), and phone numbers
  are normalised so the limit cannot be dodged by rewriting a number. An
  unlimited SMS endpoint is how SMS-pumping fraud runs up a phone bill.
- **Push notifications are transactional only**: order progress, support
  answers, job offers. Promotional pushes would need consent under §7 UWG and
  are not sent. Texts carry nothing private on the lock screen; chat
  notifications say who wrote, never what. Devices the push service reports as
  gone are retired, and a token re-registered by another account moves to it.
- **No launch-waitlist signup.** Collecting emails to announce a launch is
  promotional and needs double opt-in; it is not built. Saved out-of-zone
  addresses already show where demand is.

## 16. Points expiry, shop teams, photo storage, one shop declining

- **Points lapse after three years (§307 BGB, §195 BGB).** A clause that lets
  earned benefits vanish quickly can be an unreasonable disadvantage under
  §307. Three years matches the standard limitation period, which is the
  usual yardstick for vouchers. Redemptions use the oldest points first, so
  nothing lapses while newer points are spent. A month before, the customer
  gets an email and a push saying how many and when, once per month however
  often the sweep runs. Lapsing is written as its own ledger line, never by
  rewriting history.
- **Shop teams (GDPR Art. 32).** A shop manages its own staff: owners invite
  anyone, managers only counter staff, a shop always keeps an active owner,
  and nobody can change their own role. Invitations are one-time links (only
  a hash is stored, valid seven days). Disabling someone revokes their
  sessions and is checked on every request, so a token in hand stops working
  at once, which matters for people who handle customers' names and orders.
- **Photos stay in the EU and are never public.** Doorstep and chat photos go
  to an S3-compatible bucket in an EU region, reached only through signed
  links that expire within the hour. Prefer an EU-owned provider (Hetzner, IONOS,
  OVHcloud, Scaleway): a bucket in Frankfurt run by a US company is still
  within reach of the US CLOUD Act, which a transfer impact assessment would
  have to address. Production refuses to start without a bucket rather than
  keep photos in memory. EXIF data, including GPS, is stripped before storage.
- **One shop declining part of an order.** The customer agreed to one price
  for everything. When a shop cannot supply its part, the order is
  re-priced: its goods and the extra pickup fee leave the order, fees never
  rise, the invoice split is redone so each shop's invoice still matches what
  is charged, and credit that paid for removed goods returns to the wallet.
  The amount only ever goes down, so the existing payment hold still covers
  it and no new authentication is needed; only the lower amount is charged.
  A shop that has accepted cannot drop out quietly (409). A shop that
  declined loses access to the order and cannot swap its goods back in.
- **Substitutions return credit.** Re-pricing after a substitution now gives
  back credit that paid for removed goods. Before, the order got cheaper but
  the credit was lost, which would have breached the wallet's rule that
  purchased credit is always refundable (section 9).
- **No re-pricing after the goods leave the shops.** Marking an item
  unavailable is only possible while the order is being prepared or waits for
  the courier. Afterwards a missing item is a complaint with a refund, never
  a silent change to a payment already taken.

## 17. Credit in group orders, calls between customer and courier

- **Each person's credit pays only for their own share (ZAG).** A guest's
  credit is reserved when they confirm, so their card hold covers only the
  rest, and spent from their own wallet when the order is placed. Who paid
  what is frozen on the order. Every later step is settled person by person:
  - a cancellation fee is split by share; each person's part comes off their
    own card first, then their own credit, and the rest of their credit goes
    back to their own wallet;
  - at delivery the final total (after any substitutions) is split by share,
    and credit that a person no longer needs goes back to them;
  - refunds go back to each person's own card or wallet, split by what each
    paid.
  Moving one user's balance into another's wallet would be a payment service,
  and the wallet's exemption (section 9) depends on never doing that.
- **Cashback on a group order** goes to the host on their own share only. It
  is earned on money paid, and the guests' money was not the host's.
- **Calls go through a platform number, and nobody's number is shared (GDPR
  Art. 5(1)(c), Art. 25).** A customer's phone number is personal data that
  the courier does not need, and vice versa. The app gets a one-time code;
  the call is connected through the platform's number, which is all either
  side sees. Calls are possible only while a courier is on the order.
- **Calls are not recorded.** Recording a private conversation without
  consent is an offence (§201 StGB), and nothing about a delivery needs it.
  Nothing stored about a call holds a phone number: the code row is deleted
  after a day, and the numbers are looked up only at the moment of
  connecting.
- **Provider.** sipgate GmbH (Düsseldorf) carries the calls and is bound by
  telecommunications secrecy (§3 TDDDG). It needs a data processing agreement
  (Art. 28) like every other processor. Its webhook is accepted only with the
  secret configured in its URL and a valid sipgate signature, checked against
  the key sipgate publishes.
- **The chat stays between customer and courier.** The live chat connection
  admits the same people as the chat itself (customer, courier, staff), not
  everyone who can act on the order: the shop has no need to see doorstep
  photos or a courier's shared location.
