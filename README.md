# hub-package-2 — Salesbricks → HubSpot sync

A HubSpot app (developer platform, `platformVersion` 2026.03) that keeps HubSpot
Deals and Companies in step with Salesbricks revenue data. Salesbricks pushes
order, invoice and subscription webhooks to a HubSpot serverless endpoint, which
verifies the payload, maps the fields and writes them to the CRM.

> **Status: not shippable as specified.** The app builds, deploys and runs, but
> HubSpot's serverless gateway strips the `X-SALESBRICKS-KEY` header that carries
> the Salesbricks payload signature, so the mandated verification can never
> succeed. See [Known platform gaps](#known-platform-gaps). A decision is parked
> in the operator queue.

## What it does

| Salesbricks event | HubSpot effect |
|---|---|
| `order.stage.change`, `order.complete`, `order.closed.lost`, `order.closed.delete`, `order.end`, `order.new-ramping-period`, `order.terminated` | Patch the linked Deal with the order's commercial fields |
| `invoice.start`, `invoice.past.due`, `invoice.payment.succeeded`, `invoice.payment.failed` | Stamp the linked Deal with the latest invoice status, due date and paid date |
| `subscription.inactive` | Read the customer back from the Salesbricks GraphQL API and patch the linked Company with subscription-health fields |

The sync is one-directional (Salesbricks → HubSpot). The app never creates Deals
or Companies; record creation stays with the native Salesbricks integration, and
this app only maintains fields on records that are already linked.

## Layout

```
src/app/app-hsmeta.json                          app component
src/app/functions/salesbricks-webhook-hsmeta.json  function component + endpoint + secrets
src/app/functions/SalesbricksWebhook.js          the whole function (see note below)
scripts/hubspot-properties.json                  custom property definitions
scripts/create-hubspot-properties.js             one-off portal setup
tests/                                           57 unit tests (node:test)
```

`SalesbricksWebhook.js` is one large, sectioned file on purpose. HubSpot's
2026.03 runtime deploys **only** the file named by `config.entrypoint`, renaming
it to `/var/task/file.js`; sibling and nested modules are not shipped with it. A
`require('./signature')` therefore builds cleanly and then throws
`MODULE_NOT_FOUND` on the first request. This was confirmed on a live deployment
(builds #2 and #3 in the test account below) before the modules were folded into
the entrypoint. The section internals are exported next to `main` so the tests
can address them individually.

## Setup

### 1. Create the custom properties

The app writes 14 Deal properties and 9 Company properties. It does not create
them; a webhook against a portal that is missing one fails with a HubSpot 400
naming the property.

```shell
HUBSPOT_ACCESS_TOKEN=<token with crm.schemas.deals.write + crm.schemas.companies.write> \
  node scripts/create-hubspot-properties.js
```

Pass `--dry-run` to list what would be created. Re-running is safe: an existing
property comes back as 409 and is reported as `exists`.

#### Deal properties

| Internal name | Type | Source |
|---|---|---|
| `salesbricks_order_id` | text | `order.id` |
| `salesbricks_order_stage` | select | `order.stage` |
| `salesbricks_order_type` | select | `order.order_type` |
| `salesbricks_arr` | number | `order.arr` |
| `salesbricks_contract_value` | number | `order.grand_total` |
| `salesbricks_billing_schedule` | select | `order.billing_schedule` |
| `salesbricks_starts_at` | date | `order.starts_at` |
| `salesbricks_ends_at` | date | `order.ends_at` |
| `salesbricks_closed_at` | date | `order.closed_at` |
| `salesbricks_auto_renews` | select (Yes/No) | derived from the order's auto-renew flags |
| `salesbricks_payment_terms` | text | `payment_terms_text` |
| `salesbricks_invoice_status` | select | derived from the invoice event type |
| `salesbricks_invoice_paid_at` | date | `invoice.paid_at` |
| `salesbricks_invoice_due_at` | date | `invoice.due_at` |

The standard `amount` property is also written, with the contract value, and
only on `order.complete` — so an in-flight negotiation never overwrites a
forecast figure.

#### Company properties

| Internal name | Type | Source |
|---|---|---|
| `salesbricks_customer_id` | text | Salesbricks customer id — **the lookup key**, populated by the native Salesbricks integration |
| `salesbricks_customer_status` | select | `customer.status` |
| `salesbricks_customer_since_date` | date | `customer.customer_since_date` |
| `salesbricks_next_renewal_date` | date | `customer.next_renewal_date` |
| `salesbricks_total_arr` | number | `customer.total_arr` |
| `salesbricks_total_committed_spend` | number | `customer.total_committed_current_spend` |
| `salesbricks_total_expected_renewal` | number | `customer.total_expected_renewal_spend` |
| `salesbricks_billing_frequency` | select | `customer.billing_frequency` |
| `salesbricks_termination_date` | date | `customer.termination_date` |

### 2. Add the secrets

```shell
hs secret add SALESBRICKS_API_TOKEN       # HMAC key + GraphQL auth
hs secret add HUBSPOT_PRIVATE_APP_TOKEN   # CRM write token
```

`HUBSPOT_PRIVATE_APP_TOKEN` takes precedence; the function falls back to the
reserved `PRIVATE_APP_ACCESS_TOKEN` that HubSpot injects automatically.

### 3. Deploy

```shell
hs project upload
```

### 4. Point Salesbricks at the endpoint

Salesbricks → **Settings → Integrations → Webhooks**, subscribing to the twelve
events in the table above, all targeting:

```
https://<portal-domain>/hs/serverless/api/salesbricks/webhook
```

## Request handling

1. Verify `base64(HMAC-SHA512(SALESBRICKS_API_TOKEN, raw_body))` against
   `X-SALESBRICKS-KEY`, compared in constant time. On any failure: **400**, and
   the body is discarded without being interpreted.
2. Suppress duplicate deliveries (by Salesbricks event id, or by event type +
   object id + `updated_at`) and out-of-order redeliveries (by `updated_at` per
   object).
3. Route on `event_type`, map the fields, and PATCH the CRM record.
4. Return **200** for everything past the signature check — including HubSpot
   failures — so Salesbricks does not retry an event a redelivery cannot fix.
   Failures are logged with the payload for replay.

HubSpot 429s and transient 5xx are retried with exponential backoff (1s, 2s, 4s,
max 3 retries), bounded to 7s total so the retry budget always fits inside the
15-second function timeout. Other 4xx are not retried.

## Tests

```shell
npm test
```

57 tests covering signature verification (including forged signatures, tampered
bodies, wrong tokens and missing headers), enum/date/amount mapping, every
subscribed event's routing, retry and failure behaviour, duplicate and stale
delivery suppression, and the GraphQL enrichment path.

## Known platform gaps

These are platform limits confirmed against live HubSpot builds and deployments,
not implementation choices.

### 1. `X-SALESBRICKS-KEY` never reaches the function — blocking

HubSpot's serverless gateway passes through standard headers and `Authorization`
but strips arbitrary custom headers. A live request carrying
`X-SALESBRICKS-KEY` and `X-Custom-Test` arrived at the function with neither
present:

```
headers seen by the function:
  X-IP-Country, true-client-ip, cf-threat-score, User-Agent, Accept-Encoding,
  Authorization, cf-ja4, cf-bot-score, cf-verified-bot, cf-device-type,
  Content-Length, Content-Type, Accept, Connection, Host, cf-ja3-hash,
  X-Forwarded-For

X-SALESBRICKS-KEY reached function: False
X-Custom-Test     reached function: False
```

Salesbricks delivers the signature only in `X-SALESBRICKS-KEY`, so the
verification specified for this app cannot succeed on a HubSpot serverless
endpoint. The correctly-signed live request in the deployment evidence below is
rejected with 400 for exactly this reason.

The code is written to the spec and is correct the moment the header arrives.
Resolving this needs a decision that is not the build's to make; the options are
recorded in the parked intervention.

### 2. No raw request body

`context` exposes `body` as an already-parsed object and has no `rawBody`. The
function prefers raw bytes when the runtime supplies them and otherwise
re-serialises with `JSON.stringify`, flagging the check as inexact in the logs.
Re-serialisation reproduces compact JSON with insertion-ordered string keys, but
it is not guaranteed to reproduce the exact bytes Salesbricks signed
(whitespace, unicode escaping and number formatting are all unconstrained).

### 3. Distribution and auth

2026.03 serverless functions require **private** distribution with **static**
auth. The scaffold's `marketplace`/`oauth` combination is rejected at build time:

```
- This feature is only available in PRIVATE distribution type.
- App functions with endpoints are only available for private apps with static
  auth. Your app is currently using `oauth` auth on `marketplace` distribution.
```

`src/app/app-hsmeta.json` is currently set to `private`/`static`, which is the
only configuration in which the delivered code builds at all. This conflicts
with `appnigma.yaml`'s `deliverable: app_listing` (a marketplace listing), and
is parked for a decision. Reverting is a one-file change: set
`config.distribution` to `marketplace` and `config.auth.type` to `oauth`, and
re-add `redirectUrls`.

### 4. Plan entitlements

Serverless functions require an Enterprise plan, and public endpoints
specifically require **Content Hub Enterprise**. Uploading to the standard
developer account fails with:

```
salesbricks_webhook_receiver failed to deploy because your HubSpot plan doesn't
include serverless functions.
```

### 5. Unconfirmed Salesbricks details

- The GraphQL field names in `CUSTOMER_QUERY` follow the spec's Company mapping
  table but have not been checked against a live schema; no Salesbricks API
  token was available. A mismatch surfaces as a logged
  `Cannot query field ...` GraphQL error, and no Company write follows.
- Amount units are assumed to be the currency major unit. If a portal's
  Salesbricks account emits minor units, change `AMOUNT_DIVISOR` to `100`.
- `order.terminated_at` and per-product quantities have no destination property
  in the agreed mapping and are not written.

## Deployment evidence

Test account `sb-hubspot-sync-f74932d0` (247089762), Enterprise tiers, created
for this build.

| Build | Result |
|---|---|
| #1 (dev account 247039764, `marketplace`/`oauth`) | failed — distribution, auth and plan errors |
| #2, #3 (test account) | built and deployed; runtime `MODULE_NOT_FOUND` on the split modules |
| #8 (test account) | built, deployed and serving; entrypoint self-contained |

Live endpoint: `https://247089762.hs-sites-na2.com/hs/serverless/api/salesbricks/webhook`

```
valid signature   -> 400 {"error":"invalid_signature"}   (header stripped, see gap 1)
forged signature  -> 400 {"error":"invalid_signature"}
no signature      -> 400 {"error":"invalid_signature"}
tampered body     -> 400 {"error":"invalid_signature"}
```

## Out of scope

Salesbricks Usage API; HubSpot → Salesbricks write-back; creating Deals or
Companies; shipment/transit integration; Salesbricks AI Agent / BrIQ; HubSpot
reporting dashboards and workflow triggers; delay notifications.
