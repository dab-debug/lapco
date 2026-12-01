# Business Management V3 — foundation

An offline-first, multi-interface rebuild of the uploaded `business-sheet-v2.html`.

## What is in this first milestone

- Shared TypeScript business domain for products, invoices, purchases, stock adjustments and credit payments.
- Strict validation (invalid numbers are rejected; they are never silently converted to zero).
- Money represented internally as integer minor units (kobo for NGN) to avoid floating-point currency drift.
- Historical stock calculations and chronological stock validation.
- An offline outbox model with idempotency keys for safe retry after connectivity returns.
- Starter app folders for the web and mobile clients.

This is a **foundation**, not yet a deployable production system. Authentication, server API, conflict resolution UI, migrations, and full mobile/web screens are the next milestones.

## Stack

- TypeScript shared domain
- Next.js web client
- Expo / React Native mobile client
- SQLite on mobile, IndexedDB on web
- PostgreSQL + Supabase Auth for cloud persistence and identity

## Requirements

- Node.js 20+
- pnpm 9+

## Setup

```bash
corepack enable
pnpm install
pnpm test
pnpm typecheck
```

## Project layout

```text
apps/
  mobile/       Expo React Native app
  web/          Next.js web app
packages/
  core/         Shared business rules and validation
  sync/         Offline outbox and sync contracts
```

## Offline-first rules

1. Save each business operation locally before showing success.
2. Give every operation a globally unique ID and idempotency key.
3. Never silently overwrite a transaction from another device.
4. Server-side permissions must be checked for every write.
5. Financial corrections should be represented by audited edits/reversals, not destructive history loss.
6. Sync retries must be safe: replaying an operation must not create a duplicate sale/payment.

## Important migration note

The V2 data model used `items`, `inv`, `buys`, `adj`, `next`, and embedded invoice `pays`. The new domain model preserves those concepts but normalizes payments into their own records. A dedicated, tested V2 import tool will map old records into V3 and report records it cannot safely migrate. Do not delete the V2 file or its backups.
