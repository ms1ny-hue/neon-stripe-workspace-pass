# Stripe Checkout + Neon PostgreSQL: paid workspace access without duplicate provisioning

A small, runnable starter for selling a **one-time workspace pass**: the buyer returns from Stripe Checkout, but the application does not unlock the workspace until its own backend confirms payment and records a durable entitlement. PostgreSQL makes payment confirmation, access, and the downstream provisioning job atomic.

A useful distinction: a webhook can be delivered repeatedly; two distinct notifications can refer to the same purchase. Deduplicating only the event ID is not sufficient. This starter deduplicates both **delivery** and **business effect**.

![Architecture](docs/architecture.svg)

**Interactive exercise:** [Open the hosted simulation](https://ms1ny-hue.github.io/neon-stripe-workspace-pass/) or open [demo/index.html](demo/index.html) locally in a browser; it needs no server, credentials or dependencies. The simulation is not a cloud payment test. The Pages entry point is an identical copy at `docs/index.html`; keep both synchronized when editing the demo.

![Workspace-pass simulator showing confirmed payment and one durable job](docs/demo-desktop.png)

Project by [Agentic Finance HQ](https://agenticfinancehq.com/).

## Run locally in two minutes

Requirements: Node 22+, npm, and local PostgreSQL 16+ executables (`initdb`, `pg_ctl`). No Stripe account, Neon account, network key, actual payment or subscription required for the fixture.

```sh
npm ci --ignore-scripts
npm run demo
npm test
```

The demo uses the actual Stripe SDK webhook-signature verifier, an HTTP server, and PostgreSQL. The session retrieval function substitutes synthetic Stripe responses. Tests create a disposable local database listening on a private Unix socket and clean it up when finished. Your existing Postgres instance is not touched. The initial package installation requires registry access; the demo and tests do not call external APIs.

Expected demo output:

```text
Access before payment: false
Unpaid checkout: { received: true, outcome: 'not_paid' }
Payment confirmed: { received: true, outcome: 'granted' }
Replay same event: { received: true, outcome: 'duplicate_event' }
Access for purchaser: true
Access for another organization: false
Durable provisioning jobs: 1
```

The 10 test cases cover 32 simultaneous signed-event equivalents (16 distinct IDs replayed), delayed payments, invalid signature, amount/currency/price mismatch, cross-organization access, unknown session, receipt/grant/outbox rollback and replay. See `test/workspace-pass.test.mjs`.

## Where it fits

| Product | Concrete use | What the entitlement means |
|---|---|---|
| Architecture or creative studio | A client purchases access to a project-review room. | Enable its team's review workspace. |
| Professional education | A firm buys access to an advanced workshop's shared materials. | Allow the firm's authorized participants into the workshop workspace. |
| Manufacturing or equipment hire | A customer orders a paid equipment-preparation workspace. | Unlock a logistics checklist; payment does not confirm physical availability. |
| Software vendor | A client pays for an isolated implementation or evaluation workspace. | Enable the tenant-specific software workspace. |
| Legal and healthcare administration | An organization buys access to a non-sensitive document-intake or scheduling workspace. | Enable an administrative interface, **not** eligibility, coverage, clinical or legal advice; never put case records in payment metadata. |

This is one-time payment only. It does not implement recurring subscription lifecycle, partial refunds, disputes, cancellations, identity management, or regulated handling of funds. Those require separate state transitions and review before production.

## How the implementation works

1. An authorized operator creates an order with `createOrder`: a server-owned organization and workspace, one configured Stripe Price, integer amount, and currency. The database prevents creating a second order for that same workspace.
2. `scripts/new-checkout.mjs` retrieves the sandbox Price, verifies it matches the configured one-time USD amount, and creates hosted Checkout using the order UUID as metadata and a stable idempotency key. It binds the returned Session ID to the existing order. If that Session is already bound, the script reads it rather than creating another.
3. `POST /webhook` verifies the Stripe signature over unmodified request bytes. The server retrieves the current Checkout Session, including line items. It does not assume a completion event means paid.
4. Inside one PostgreSQL transaction, the application locks the order, verifies its exact session and expected purchase, records receipt of the event, then creates one access grant and one outbox job. Both database uniqueness constraints and a row lock prevent concurrent double-fulfillment.
5. Only a successful commit returns HTTP 200 for a new grant. On transient processing failures, HTTP 503 allows Stripe to retry. Replaying an event after a rolled-back transaction completes the business operation rather than getting ignored prematurely.
6. Read access using `hasWorkspaceAccess(pool, trustedOrganizationId, workspaceKey)` in the application's authenticated backend. Never take organization identity directly from a query string or client-provided body.

### SQL tables and invariants

- `pass_orders`: one order per organization and workspace; unique bound session.
- `webhook_receipts`: one row per Stripe event ID. A receipt is associated with an actual server order; mismatches are recorded without granting access.
- `workspace_grants`: one row per order and organization/workspace combination.
- `provision_outbox`: one durable work item for each new grant. An external worker is not included; if added, use an idempotent downstream operation keyed by order ID, and maintain a separate delivery state and retry policy.

The provider retrieval runs before opening the database transaction so a network call does not hold a row lock. The session's current paid status is authoritative for this narrow fulfillment workflow; an older unpaid event cannot revoke a grant. An event arriving before the order's Checkout Session ID is bound receives a retryable response. A stranded unbound order more than 23 hours old fails closed instead of generating a potentially duplicate purchase after Stripe's idempotency key may have expired.

Unknown/unrelated orders or wrong event mode are acknowledged without access. Payment/session mismatches return 200 and record `mismatch`; implement an operator alert before use beyond this sandbox. Absence of a grant means no access.

## Connect a real Neon development branch and Stripe test sandbox

This route has **not** been executed against Neon or Stripe cloud APIs here. Follow it only with explicit authorization to use an isolated development environment. Do not turn on paid features or use live keys.

1. Use a Neon development database or disposable branch with synthetic data. Copy its pooled connection string to `DATABASE_URL` (host contains `-pooler`) and its direct connection string to `DATABASE_URL_UNPOOLED`. Retain certificate validation (`sslmode=verify-full`). Keep credentials outside source control.
2. Create or select a **test-mode** Stripe one-time USD Price of your intended fixed amount, with no taxes, discount codes, shipping or adaptive price conversion. Set its ID and amount (integer cents). The example expects $25.00. Store a test secret key only. The sample refuses live keys.
3. Copy `.env.example` to `.env`, supply the development credentials and run `npm run migrate`. The migration uses the direct connection. Runtime queries use the pooled connection and hold one pool client across each interactive transaction.
4. Use the official [Stripe CLI](https://docs.stripe.com/cli/install) with a sandbox account. Run `stripe listen --all-snapshot --forward-to localhost:4242/webhook` in a separate terminal (Stripe CLI 1.51+). Copy the listener's `whsec_` secret to your local `.env`. This is not your API secret.
5. Run `npm start`. Run `npm run checkout -- demo-org workshop-a` in another terminal. The command creates a test Checkout URL for the stored order. Open it yourself and use an official Stripe [test payment method](https://docs.stripe.com/testing), not a real payment card.
6. Wait for the signed webhook. Returning to the success page alone does not grant access. Query the development database using the Neon SQL Editor:

```sql
SELECT organization_id, workspace_key, granted_at
FROM workspace_grants ORDER BY granted_at DESC;

SELECT event_type, outcome, created_at
FROM webhook_receipts ORDER BY created_at DESC;

SELECT organization_id, workspace_key, created_at
FROM provision_outbox ORDER BY created_at DESC;
```

Subsequent receipt of a duplicate event should not add another grant or job. For a genuinely delayed method, use a suitable asynchronous sandbox payment option and observe unpaid → paid. Generic `stripe trigger checkout.session.completed` events without this app's server-owned order are intentionally ignored.

## Before production

An actual service needs an authenticated purchase endpoint with verified tenant memberships and rate limiting; a least-privilege app database role (separate migration credentials); tenant access controls/RLS where appropriate; HTTPS webhook endpoint; monitoring and retries for pending orders and mismatches; refund/dispute/revocation policy; external outbox worker with retries and reconciliation; backup and data-retention controls. Do not expose the `checkout` operator CLI or local listener directly to untrusted users. Confirm the installed SDK/API version against the account's snapshot webhook settings. Do not interpret local tests as production resiliency or certification, and do not send billing information or secrets to logs or URLs.

## Primary references

- [Stripe: Fulfill orders](https://docs.stripe.com/checkout/fulfillment), including asynchronous payment confirmation.
- [Stripe: Receive and verify webhooks](https://docs.stripe.com/webhooks), duplicate deliveries and signatures.
- [Stripe: Create Checkout Session](https://docs.stripe.com/api/checkout/sessions/create).
- [Stripe: Idempotent requests](https://docs.stripe.com/api/idempotent_requests).
- [Neon: Connection methods](https://neon.com/docs/connect/choose-connection) and [connection pooling](https://neon.com/docs/connect/connection-pooling).
- [Neon: Security checklist](https://neon.com/docs/security/security-checklist).
- [PostgreSQL: Explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html).

Independent starter, not an official Stripe or Neon integration. All local data is synthetic. No real credential, paid service, cloud payment, development database provisioning or deployment was used in preparing this project.

## Related implementation guides

- [Native Stripe-to-PostgreSQL synchronization](https://agenticfinancehq.com/resources/build-notes#real-time-stripe-data-postgres-next-gen-data-pipeline)
- [Subscription self-service and access state](https://agenticfinancehq.com/resources/build-notes#stripe-customer-portal-entitlements)
