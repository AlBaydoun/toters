# Liefero

A multi-vertical on-demand delivery marketplace for Germany and the EU —
restaurants, groceries, pharmacy and retail in one app, plus **Butler**, a
buy-anything errand service that works with stores that aren't partners.

Built after a study of the Toters model (Lebanon/Iraq), re-engineered from the
ground up for European operating conditions. It is an independent
implementation: no Toters code, branding, assets or data are used.

> **`Liefero` is a placeholder name** pending EUIPO/DPMA trademark clearance.
> See `docs/04-germany-launch.md` §7 before any public use.

## Documentation

| Doc | What's in it |
|---|---|
| [`docs/01-product-teardown.md`](docs/01-product-teardown.md) | The Toters model, feature inventory, and where Germany forces divergence |
| [`docs/02-architecture.md`](docs/02-architecture.md) | Stack rationale, order lifecycle, dispatch, pricing |
| [`docs/03-eu-compliance.md`](docs/03-eu-compliance.md) | VAT, PAngV, LMIV, Pfand, JuSchG, GDPR, DSA, platform-work rules — and where each is implemented |
| [`docs/04-germany-launch.md`](docs/04-germany-launch.md) | Market entry sequencing, city selection, unit economics, pre-launch checklist |

## Layout

```
packages/shared/     Pure domain logic: money, VAT, pricing, order FSM, wage rules
services/api/        Fastify + Prisma + Postgres/PostGIS
apps/mobile/         Expo React Native customer app (Android-first)
apps/courier/        Courier app (scaffold)
apps/merchant/       Merchant console
infra/               Local Postgres + Redis
```

## Getting started

```bash
npm install
cp .env.example .env

npm run db:up            # Postgres (PostGIS) + Redis
npm run db:migrate -w @liefero/api
npm run db:seed          # Seeds a Leipzig launch zone

npm run dev:api          # http://localhost:4000
npm run dev:mobile       # Expo; Android emulator reaches the API at 10.0.2.2
```

Run the domain tests — these cover the rules that are expensive to get wrong:

```bash
npm test -w @liefero/shared
```

## Verification

```bash
npm ci
npm run generate -w @liefero/api   # Prisma client — the API's types come from it
npm run build -w @liefero/shared   # consumers use its declarations, not its source
npm test                           # 183 shared + 44 API unit tests
npm run typecheck                  # API, customer app, courier app, merchant and admin consoles

# Integration tests against a real PostGIS (60 tests: SQL, money, subscriptions,
# referrals, recurring, group and multi-store orders, search, recommendations,
# cards, delivery instructions, issue reports, receipts, onboarding, staff
# accounts, push, sign-in codes, points expiry, shop teams, photo storage,
# one shop declining its part of an order, group credit, masked calls)
export DATABASE_URL=postgresql://liefero:liefero@localhost:5432/liefero?schema=public
npm run migrate:deploy -w @liefero/api
NODE_ENV=test JWT_ACCESS_SECRET=dev-access-secret JWT_REFRESH_SECRET=dev-refresh-secret \
  npm run test:integration -w @liefero/api
# The tests leave their shops behind. After many local runs, searches near the
# test location start to return only the nearest 100 of them; CI always
# starts from an empty database. To do the same locally (this wipes it):
#   npm run test:integration:fresh -w @liefero/api
```

CI runs all of the above on every push, plus a check that `schema.prisma` has
not drifted from the committed migrations.

## What's actually built

**Domain logic** (`packages/shared`, 26 tests) — German VAT with pro-rata fee
apportionment, delivery fee with distance taper and capped surge, order state
machine, tiered cancellation policy, statutory wage floor, ArbZG working-time
guards, dispatch scoring, PAngV unit pricing, JuSchG age rules.

**API** (`services/api`, 6 tests) — OTP auth, addresses with serviceability,
PostGIS discovery, catalog, cart, checkout, orders with live tracking, Butler,
dispatch with recorded decision reasons, payments, loyalty and punch cards,
grocery substitutions, courier shifts and payroll, age verification, GDPR
data-subject rights, retention sweep. Points lapse after three years, oldest
first, with an email and push a month before; photos go to an S3-compatible
bucket.

**Merchant console** (`apps/merchant`) — live order queue with accept/reject and
prep-time capture, the LMIV allergen editor that unblocks selling, availability
toggles, store pause, and a statement showing commission as an explicit line.
Owners and managers invite their own team (managers only counter staff; a shop
always keeps an owner), and disabling someone ends their session at once. In a
multi-store basket a shop can decline its own part: its items leave the order,
the extra pickup fee goes, fees never rise, surplus credit returns to the
wallet, and the order carries on with the other shop. Only when the last shop
declines is the whole order rejected.

**Customer app** (`apps/mobile`) — discovery, checkout with the full price and
VAT breakdown, live map tracking, order chat with photos, Butler.

**Calls without sharing numbers** — while a delivery is under way, customer and
courier can call each other through a platform number at sipgate. The app
gets a one-time code, the phone dials the platform and sends the code, and the
call is connected with the platform's number shown on both ends. Codes are
single-use, last ten minutes and are capped at six per side per order. Calls
are not recorded, and nothing stored about them holds a phone number.

**Group orders with wallet credit** — anyone in a group basket can put their
own credit toward their own share, and their card covers the rest. Who paid
what is frozen on the order, and cancellations, deliveries, substitutions and
refunds are all settled person by person, so credit only ever goes back to
whoever spent it.

**Wallet** — customers deposit money by card/SEPA/PayPal and spend it on future
orders, with a bonus of up to 8% on larger top-ups. Balance is split into
purchased (refundable, permanent) and granted (expires, not cashable) because
that split is what keeps the feature inside the ZAG limited-network exception
rather than making us an unlicensed e-money issuer. Tips can also be added up to
48h after delivery, charged to a card and passed 100% to the courier.

**Cashback bonus** — customers earn a percentage of what they actually paid back
as spendable credit on delivery: 2/3/5% by tier, stackable campaign boosts,
capped per order, clawed back on refund. Earned on money paid rather than basket
value, so credit-funded spend cannot mint more credit.

**Courier identity and ratings** — the courier's photo, first name and star
rating appear during tracking and in chat. Customers rate the food and the
delivery on one screen, with structured compliments alongside free text.
Couriers see everything said about them, can contest it, and control their own
photo.

**Live tracking and chat** — the courier moves on a real map with an animated
marker and a cycling route from OSRM; customer and courier chat in-thread with
photo sharing. Neither side ever sees the other's phone number, EXIF is stripped
from every upload on ingest, image URLs are signed and short-lived, and the
thread closes after delivery and is purged at 90 days.

**Courier app** (`apps/courier`) — shift control with live earnings and the
visible wage guarantee, offers with an assignment explanation, delivery flow,
ID verification.

**Production plumbing** — a transactional outbox: domain events are written in
the same transaction as the change and delivered with retries, then parked for a
human if they keep failing. Handlers are idempotent. Also idempotency keys on
every money-moving endpoint, circuit breakers around routing and the PSP, and
correlation ids from request through outbox.

**Risk engine** — scored ALLOW / REVIEW / BLOCK at signup, checkout, top-up,
refund and referral, with an explanation for every decision (GDPR Art. 22), a
human review queue, and checks for referral farms and courier–customer
collusion.

**Dispatch and prediction** — joint courier assignment (Hungarian algorithm),
batching by cheapest insertion with ride-time limits for hot food, a learned
ETA that promises at its P80, per-merchant prep-time estimates, and a demand
forecast that positions idle couriers.

**Liefero Plus** — a monthly or annual subscription: free delivery above a
threshold, a lower service fee and a cashback boost. Built to German
subscription law (§11 of the compliance doc): the "Zahlungspflichtig
abonnieren" button, the §312k cancellation button, one free trial per
customer, and dunning that ends an unpaid subscription instead of leaving it
running.

**Referrals** — "give €5, get €5". Paid on a real delivered order, never at
signup. The referrer is paid only after a refund-free hold, identity checks and
a monthly cap.

**Recurring orders** — "every Tuesday at 18:00", kept in Berlin time across
clock changes. Each run is priced fresh, never charged above the customer's
limit, and authorised off-session. One tap to skip, pause or stop.

**Group orders** — a shared basket where everyone pays their own share on their
own card. The platform never moves money between users.

**Multi-store baskets** — two nearby shops in one delivery for an extra pickup
fee. Each shop sees and progresses only its own part, the courier confirms each
pickup, hot food is collected last, and each seller issues its own invoice.

**Search** — products across every store that delivers to you, or within one
store. "kase" and "kaese" both find "Käse".

**Recommendations** — "Nochmal bestellen" and "Beliebt in deiner Nähe", each
with the reason it is shown, and a switch to turn off recommendations from your
own orders (DSA Art. 27, GDPR Art. 21).

**Problem reports** — missing, wrong or damaged items, refunded either to the
card or as credit, whichever the customer chooses. Small claims are refunded
immediately; larger ones go to a staff queue with a 48-hour promise.

**Receipts** — emailed on delivery: the shop's invoice for the goods and
Liefero's for the fees, as German VAT law requires. Also available in the app.

**Onboarding** — public application forms for shops (collecting the trader
information DSA Art. 30 requires) and couriers, staff review, and one-time
links to set a password. Shops start unverified; couriers start inactive until
their contract is signed.

**Cards and delivery instructions** — remove a card or change the default;
add "leave at the door", "don't ring" and a note to each order.

**Admin console** (`apps/admin`) — for Liefero staff: the problem-report queue
(with the customer's photos), shop and courier applications, shop verification,
courier activation, team management and the audit log. Sign-in needs a password
and an authenticator-app code. Create the first owner with:

```bash
npm run admin:create -w @liefero/api -- you@liefero.de "Your Name" OWNER
```

which prints a one-time setup link for setting the password and enrolling the
authenticator app.

**Push notifications** — order accepted, on its way, delivered; support
answers; recurring-order reminders; chat messages; and, for couriers, new job
offers while the app is in the background. Sent through Expo's push service.

### Payments: what "built" means here

The flow is complete and tested — authorise at placement, capture at delivery,
over-capture refused and surfaced as needing fresh authorisation, SCA handling,
refunds, voids. `StripePsp` implements the calls against Stripe's API; `FakePsp`
backs the tests and local development. **It has not been run against a real
Stripe account**, so treat the Stripe implementation as unverified against the
live API even though its semantics are covered by tests.

## Security note

An earlier revision took `actorType` from the request body on
`/orders/:id/transition`, which let any authenticated customer accept, reject or
complete **any order in the system**. `/payroll/run`, `/payments/capture`,
`/payments/void`, `/dispatch/assign` and `/shifts/record-drop` were
unauthenticated outright — the first of those returned courier names and
earnings.

Both are fixed. The actor now comes from the signed token, ownership is checked
per order, and internal endpoints require a service token. The ownership
decision lives in `packages/shared/src/authorisation.ts` as a pure function with
its own tests, including a regression test for the impersonation case, so it
fails closed on any actor type nobody has explicitly handled.

If you fork this before that commit, take the fix.

A later audit found money bugs of the same severity, fixed in "Close the credit
leak":

- Credit applied at checkout was discounted but not deducted, so a customer
  could reuse the same balance on every order.
- Cancelling an unaccepted order turned its full value into wallet credit and
  left the card hold in place.
- `/payments/refund` accepted any customer token, with no cap.
- Delivery settlement marked payments captured without ever calling the PSP.

Each one now has a regression test against a real database.

Building the Toters-parity features surfaced four more:

- **Merchant and courier sign-in never worked.** Every session token needed a
  customer account, so staff and courier logins failed with a 500. Courier
  passwords were also checked against a placeholder hash, and the courier app
  had no sign-in screen.
- **Token refresh turned every session into a customer session**, so a
  merchant was silently downgraded after 15 minutes.
- **Every malformed request returned 500** instead of a 400 that says what was
  wrong, because the error handler did not recognise validation errors.
- **The GDPR retention sweep was never scheduled.**

Finishing the remaining items surfaced more:

- **Sign-in codes were never sent.** They were stored and logged in
  development, but no SMS or email went out, so nobody could sign in. The
  request endpoint also had no per-number limit.
- **The customer app had no sign-in screen, no store menu and no address
  picker.** Discover navigated to screens that did not exist, and nothing
  led to checkout, so an order could not be placed from the app.
- **Throttled requests returned 500**: the error handler turned every status
  it did not recognise, including the rate limiter's 429, into a server error.
- **There was no way for staff to sign in.** Admin endpoints were reachable
  only with hand-made tokens.

Closing the smaller gaps surfaced more:

- **Credit could vanish when an item was substituted.** Re-pricing an order
  lowered what it cost but never returned the credit that had paid for the
  removed goods.
- **A shop in a multi-store basket could act on the other shop's goods**, and
  the second shop could not act on its own: order access checked only the
  shop the order was filed under.
- **Items could be marked unavailable after delivery**, re-pricing an order
  whose payment had already been taken.
- **Development photo links could be forged.** They were signed with a plain
  hash of the file name and expiry, which anyone could compute.
- **Group-order shares came back in arbitrary order**, because participants
  were loaded without a sort.

Group credit surfaced two more, both about group orders paid by several
people:

- **Refunds went to the wrong person.** A refund as credit always went to
  the host's wallet, and a card refund to whichever card came first, even
  when the money had come from a guest.
- **The host earned cashback on the guests' money.** Cashback is earned on
  money paid; the host now earns only on their own share, and a refund takes
  back only the cashback on the host's own part of it.

Reviewing that work found one more:

- **A shop could listen in on the customer–courier chat.** The chat's web
  routes admitted only customer, courier and staff, but the live socket
  admitted anyone allowed to act on the order, the shop included, so doorstep
  photos and shared locations reached the shop's staff as they were sent.

## Not built

- Live provider accounts. Email (Brevo), SMS (seven.io), push (Expo) and calls
  (sipgate) are
  written against each provider's documented API but none has been run
  against a live account. Without keys they keep messages in memory, which is
  what the tests check. Push also needs an Expo project id (`eas init`).
  Photo storage is the same: the S3 client is checked against AWS's published
  signing examples, not yet against a live bucket. The call webhook follows
  sipgate's Push API as its own SDK builds and parses it, and checks every
  request against the signing key published in that SDK.
- The legal entity details printed on Liefero's own invoices are placeholders
  (`LEGAL_ENTITY_*`) until the company exists.

## Legal note

Business models and feature sets aren't protected by copyright; code, text and
artwork are. This project reimplements the former and copies none of the latter.
Have German counsel review `docs/03-eu-compliance.md` before launch — it is
engineering guidance, not legal advice.
