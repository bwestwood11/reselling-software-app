# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

### Development
```bash
pnpm dev              # Start all apps in parallel (Turbo)
pnpm build            # Build all apps
pnpm lint             # Lint all packages
pnpm typecheck        # Type-check all packages
pnpm format           # Prettier format all TS/TSX/JSON/MD files
pnpm clean            # Remove all build artifacts and node_modules
```

### Per-app (run from repo root with --filter or cd into app)
```bash
pnpm --filter api dev        # Fastify API on :3001 (tsx watch)
pnpm --filter web dev        # Next.js on :3000
pnpm --filter mobile dev     # Expo dev server
pnpm --filter mobile android # Expo Android
pnpm --filter mobile ios     # Expo iOS
```

### Database (runs against packages/db, routed through Turbo)
```bash
pnpm db:generate    # Regenerate Prisma client after schema changes
pnpm db:push        # Push schema to DB (no migration file — dev only)
pnpm db:migrate     # Create and apply a named migration
pnpm db:studio      # Open Prisma Studio
pnpm --filter @repo/db db:seed  # Seed the database
```

### Environment setup
Each app needs its own `.env` file. Copy `apps/api/.env.example` → `apps/api/.env`. The web app needs `apps/web/.env.local` with `NEXT_PUBLIC_API_URL=http://localhost:3001`.

Stripe env vars required in `apps/api/.env`:
- `STRIPE_SECRET_KEY` — Stripe secret key
- `STRIPE_WEBHOOK_SECRET` — Stripe webhook signing secret
- `STRIPE_SIDE_HUSTLE_PRICE_ID` — recurring price ID for Side Hustle monthly ($39.99/mo)
- `STRIPE_SIDE_HUSTLE_YEARLY_PRICE_ID` — recurring price ID for Side Hustle yearly ($399/yr = $33.25/mo)
- `STRIPE_FULL_TIME_PRICE_ID` — recurring price ID for Full-Time monthly ($69.99/mo)
- `STRIPE_FULL_TIME_YEARLY_PRICE_ID` — recurring price ID for Full-Time yearly ($699.99/yr = $58.33/mo)
- `STRIPE_AI_CREDITS_PRICE_ID` — one-time price ID for the smart AI credit top-up (100 credits/pack)

Photo scanner (`/scan`) needs `GEMINI_API_KEY` in `apps/api/.env`; its eBay price lookups use the Browse API with the existing `EBAY_CLIENT_ID`/`EBAY_CLIENT_SECRET`/`EBAY_SANDBOX`.

Enterprise is contact-sales (no self-serve price ID). Every new subscription starts with a 7-day free trial (card required; charged when the trial ends unless cancelled).

## Architecture

### Monorepo layout
```
apps/api      — Fastify 5 REST API (Node.js, TypeScript)
apps/web      — Next.js 15 (App Router) dashboard
apps/mobile   — Expo / React Native app (tab-based, Expo Router)
packages/auth — Better Auth server config + React client
packages/db   — Prisma schema + generated client (@repo/db)
packages/types — Shared TypeScript types (MarketplaceType, enums, API shapes)
packages/ui   — Shared Radix UI + Tailwind components (Button, Card, Input…)
packages/utils — Shared utilities (pagination, currency, slugify, dates…)
config/tsconfig — Shared TS configs (base, node, nextjs, react-native)
config/eslint  — Shared ESLint config
```

Internal packages use the `@repo/` prefix. Turbo orchestrates all tasks across the workspace.

### API (`apps/api`)

**Entry:** `src/index.ts` → `src/app.ts` (Fastify instance, plugin registration, route mounting)

**Route → Service pattern:** Each route file instantiates a service class with `fastify.prisma`, applies `requireAuth` as a `preHandler`, then delegates to the service. Services own all business logic and DB queries.

```
src/routes/      inventory.ts | listings.ts | marketplaces.ts | dashboard.ts | sync.ts | upload.ts | subscriptions.ts | webhooks.ts | scan.ts
src/services/    inventory.service.ts | listing.service.ts | sync.service.ts | subscription.service.ts | marketplace/ | scanner/
src/middleware/  auth.ts (requireAuth — reads Better Auth session from headers)
src/plugins/     prisma.ts (decorates fastify with fastify.prisma)
src/jobs/        sync.job.ts (node-cron, every 30 min, syncs all active listings)
src/config/      plans.ts (plan definitions: FREE/SIDE_HUSTLE/FULL_TIME/ENTERPRISE with inventory limits, monthly AI credits, monthly+yearly Stripe price IDs, AI credit costs, top-up config)
```

**Plugins registered:** Helmet (CSP disabled), CORS (origin validation), Rate-limit (100/min), Prisma, Multipart (for file uploads).

**Auth handler:** All Better Auth routes are proxied at `/api/auth/*` via `toNodeHandler(auth)`.

**Webhook handler:** `POST /api/webhooks/stripe` is registered without `requireAuth` — Stripe signature verification is done inside the route using `STRIPE_WEBHOOK_SECRET`.

**Response shape:** `{ success: true, data?, total?, page?, totalPages? }` — errors use `{ success: false, error: string }`.

**Route summary:**

| File | Endpoints |
|------|-----------|
| `dashboard.ts` | `GET /api/dashboard/stats` |
| `inventory.ts` | CRUD on `/api/inventory` + `PATCH /:id/status` |
| `listings.ts` | CRUD on `/api/listings` + `POST /:id/publish`, `/:id/delist`, `/:id/mark-sold` |
| `marketplaces.ts` | Connections CRUD, eBay policies/categories, OAuth authorize/callback |
| `subscriptions.ts` | `GET /api/subscriptions/current`, `POST /api/subscriptions/checkout`, `POST /api/subscriptions/end-trial`, `POST /api/subscriptions/portal` |
| `sync.ts` | `POST /api/sync/all`, `POST /api/sync/listing/:id`, `GET /api/sync/events` |
| `upload.ts` | `POST /api/upload` — single image to S3 (JPEG/PNG/WebP/GIF, max 10 MB), returns `{ url, key }` |
| `webhooks.ts` | `POST /api/webhooks/stripe` — Stripe event handler (no auth, signature verified) |
| `scan.ts` | Photo scanner: `GET /config`, `POST /start`, `POST /analyze`, `POST /merge`, `POST`/`GET /ebay` on `/api/scan` |

**Marketplace routes detail:**
- `GET /api/marketplaces/connections` — list connections with account details and listing counts
- `DELETE /api/marketplaces/connections/:id` — remove connection
- `POST /api/marketplaces/ebay/setup-policies` — opt-in to SELLING_POLICY_MANAGEMENT, create/fetch fulfillment, payment, return policies
- `GET /api/marketplaces/ebay/policies` — fetch existing eBay policies
- `GET /api/marketplaces/ebay/category-suggestions?q=` — eBay category suggestions
- `GET /api/marketplaces/ebay/category-aspects?categoryId=` — required/recommended aspects for a category
- `GET /api/marketplaces/oauth/:marketplace/authorize` — build OAuth authorization URL
- `GET /api/marketplaces/oauth/:marketplace/callback` — OAuth callback (verifies state, exchanges code, stores connection)

**Subscription service (`SubscriptionService`):**
- `getCurrent(userId)` — subscription snapshot incl. AI credit balance and inventory usage/limit
- `checkInventoryLimit(userId)` / `assertCanAddInventory(userId)` — enforce the plan's hard item cap (counts `InventoryItem` rows)
- `checkAiCredits(userId, cost)` — true if entitled and the smart-AI-credit pool ≥ `cost`
- `deductAiCredits(userId, cost, description, listingId?)` — draws from the monthly allotment first, then purchased top-up credits
- `createCheckoutSession(userId, plan, interval)` — Stripe Checkout with a 7-day trial for first-time subscribers
- `createTopupCheckoutSession(userId, packs)` — one-time purchase of AI credit packs
- `endTrialNow(userId)` — ends a TRIALING subscription early (`trial_end: "now"`, `payment_behavior: "error_if_incomplete"`): charges the card immediately and grants the paid plan's full AI allotment, keyed on the resulting invoice id so the `invoice.payment_succeeded` webhook doesn't double-grant
- `createPortalSession(userId)` — creates a Stripe Customer Portal session
- `handleWebhookEvent(event)` — handles `checkout.session.completed`, `customer.subscription.updated`/`deleted`, `invoice.payment_succeeded` (monthly AI-credit replenish), and `invoice.payment_failed` (→ PAST_DUE)

**Credit model:** A single "smart AI credit" pool powers every AI feature. Monthly allotment (`aiCredits`) is reset each billing cycle; purchased top-ups (`bonusAiCredits`) never expire and are drawn only after the monthly balance is used up. Costs: SEO description = 1, background removal = 1, iron/flat-lay/ghost-mannequin = 10, photo scan = 5/10/15 per photo (Quick/Detailed/Deep). Combined PhotoRoom effects run in one API call and are charged once at the highest applicable tier (see `photoEditCreditCost` in `config/plans.ts`). Inventory is a hard per-plan item cap (FREE/trial 50, Side Hustle 1,500, Full-Time 3,000), enforced by counting `InventoryItem` rows — cross-listing to multiple marketplaces is unlimited and never charged.

### Authentication (`packages/auth`)

Better Auth with a Prisma adapter. The server config lives in `packages/auth/src/index.ts` (used by the API). The React client is at `packages/auth/src/client.ts` (used by web/mobile). Session expiry is 30 days; cookie cache TTL is 5 minutes. Email/password only — Google OAuth is disabled for now (the `socialProviders` config was removed).

The `requireAuth` middleware calls `auth.api.getSession()` and attaches the user to `request.user`.

The web app proxies auth at `app/api/auth/[...all]/route.ts` via `toNextJsHandler(auth)`.

Trusted origins: `localhost:3000`, `127.0.0.1:3000`, `relist://` (mobile scheme), `exp://*` (Expo Go), plus any custom origins from env.

**New user hook:** `databaseHooks.user.create.after` creates an INACTIVE `Subscription` placeholder (plan FREE, no credits). There is no perpetual free tier — the user starts a 7-day trial (card required) from the billing page, and credits are provisioned via the Stripe webhook.

**Email verification:** `emailAndPassword.requireEmailVerification` is `true` — a new account cannot log in until it confirms a 6-digit code. The `emailOTP` plugin (`better-auth/plugins`) generates the code and is configured with `overrideDefaultEmailVerification: true`, so both sign-up and an unverified sign-in attempt (`emailVerification.sendOnSignIn: true`) route through it instead of Better Auth's default verification-link email. Codes expire after 10 minutes (`emailOTP({ expiresIn: 60 * 10 })`). `sendVerificationOTP` in `packages/auth/src/index.ts` delegates to `sendVerificationOtpEmail` in `packages/auth/src/email.ts`, which sends via AWS SES (`@aws-sdk/client-sesv2`), reusing the S3 AWS credentials plus `EMAIL_FROM` (verified SES sender identity) and optional `AWS_SES_REGION`. Client-side, `emailOTPClient()` is registered in `packages/auth/src/client.ts`, exposing `authClient.emailOtp.sendVerificationOtp({ email, type: "email-verification" })` (resend) and `authClient.emailOtp.verifyEmail({ email, otp })` (confirm — returns a session token on success, `autoSignInAfterVerification: true`). Web has a `/verify-email` page for this; mobile's `src/lib/auth.ts` calls the same `/api/auth/email-otp/*` endpoints directly. A sign-up/sign-in response with `token: null` means verification is pending.

Exports from `packages/auth/src/index.ts`: `auth`, `Auth` (type), `Session` (type).
Exports from `packages/auth/src/client.ts`: `authClient`, `signIn`, `signOut`, `signUp`, `useSession`, `getSession`, `emailOtp`.

### Database (`packages/db`)

Prisma with PostgreSQL (Neon). Key models:

- **User / Session / Account / Verification** — managed by Better Auth; `User` also has `subscription` and `creditTransactions` relations
- **InventoryItem** — user's physical items; has child `InventoryImage[]` (url, key, isPrimary, sortOrder) and `InventoryAttribute[]`; `dimensions` stored as JSON, `tags` as String array; prices in cents; default condition GOOD, default status DRAFT, default quantity 1
- **Listing** — a marketplace listing derived from an `InventoryItem`; tracks `externalId`, `externalUrl`, `status`, `listedAt`, `soldAt`, `endedAt`, `lastSyncAt`, `syncError`, `marketplaceData` (JSON)
- **MarketplaceConnection** — stored OAuth tokens per user per marketplace; fields: `userId`, `marketplace`, `accessToken`, `refreshToken`, `expiresAt`, `accountId`, `accountName`, `isActive`; unique constraint on `(userId, marketplace)`
- **SyncEvent** — audit log of every publish/update/delist/error per listing; `status` field is a string (`success`/`failed`/`pending`); `data` is JSON
- **Subscription** — one per user; fields: `stripeCustomerId`, `stripeSubscriptionId`, `stripePriceId`, `plan` (PlanType), `status` (SubscriptionStatus), `billingInterval` ("monthly"/"yearly"), `currentPeriodStart`, `currentPeriodEnd`, `trialEndsAt`, `cancelAtPeriodEnd`, `aiCredits` (monthly allotment), `bonusAiCredits` (purchased top-ups); unique on `userId`
- **CreditTransaction** — ledger entry; `amount` is positive (add) or negative (use); linked to `subscriptionId`, `userId`, optional `listingId`

`DATABASE_URL` is used for pooled connections; `DIRECT_URL` for migrations.

**Enums:** `MarketplaceType` (EBAY, FACEBOOK_MARKETPLACE, DEPOP, MERCARI, POSHMARK, ETSY), `InventoryStatus` (DRAFT, ACTIVE, SOLD, ARCHIVED), `Condition` (NEW_WITH_TAGS, NEW_WITHOUT_TAGS, VERY_GOOD, GOOD, SATISFACTORY), `ListingStatus` (DRAFT, PENDING, ACTIVE, SOLD, ENDED, FAILED), `SyncEventType` (PUBLISH, UPDATE, DELIST, SOLD, RELIST, PRICE_UPDATE, STATUS_CHECK, ERROR), `PlanType` (FREE, STARTER, PRO, PREMIUM), `SubscriptionStatus` (ACTIVE, INACTIVE, PAST_DUE, CANCELLED, TRIALING).

Note: `packages/types` mirrors the above enums and additionally includes `WHATNOT` and `GRAILED` in `MarketplaceType` (not yet in the Prisma schema).

### Marketplace integration (`apps/api/src/services/marketplace/`)

Factory pattern: `MarketplaceFactory.create(marketplace, connection)` returns a concrete adapter extending `BaseMarketplaceAdapter` (abstract: `publish`, `update`, `delist`, `checkStatus`). eBay and Depop have real implementations; Facebook and Mercari are stubs (no public API).

`token-refresh.ts` — `refreshConnectionIfNeeded(db, connection)` refreshes the access token when < 5 minutes remain; `refreshEbayConnection` implements eBay OAuth refresh token flow. Called by adapters before making API calls.

eBay adapter maps internal `Condition` values to eBay `ConditionID` (1000 = NEW_WITH_TAGS, 1500 = NEW_WITHOUT_TAGS, 3000 = pre-owned). Uses the XML-based Trading API.

**Residential proxy / server-side Mercari (no extension):** `services/proxy/` holds the IPRoyal residential proxy config (`IPROYAL_*`; one sticky IP per user × marketplace), metered HTTP (`proxiedFetch`), and `ProxyUsage` metering plus a monthly server cross-post cap (`PROXY_CROSSPOST_MONTHLY_LIMIT`, default 1,000). `services/marketplace/mercari-server.service.ts` publishes/delists over it: photos are compressed (`services/images/marketplace-image.ts`); GraphQL goes over plain HTTP first and falls back to a browser only on a Cloudflare challenge (Browserbase when `BROWSERBASE_API_KEY` is set, via `services/playwright/browserbase.ts`, routed through the same user's proxy session; else local Chromium; the clearing browser's User-Agent is kept in `metadata.serverUserAgent` for plain HTTP) (its cookies live in `metadata.serverCookies`, never `sessionCookies`, which holds the extension's browser cookies). `jobs/mercari-server.worker.ts` runs MercariJobs (publish + delist) immediately when the extension is offline, after a grace period when it's online. Request shapes live in `services/marketplace/mercari-graphql.ts`. Everything is off unless `IPROYAL_*` + `MERCARI_SERVER_PUBLISH=true` + `REDIS_URL` are set. `jobs/poshmark-server.worker.ts` + `services/marketplace/poshmark-server.service.ts` do the same for Poshmark (publish, delist, post status) by replaying the extension's cookie jar over the proxy, gated by `POSHMARK_SERVER_AUTOMATION=true`.

**Server vs extension (`services/automation-mode.ts`):** for Mercari/Poshmark the server is the default whenever that marketplace's server switch is on; a user can opt back into the extension per marketplace (`metadata.automationMode`, `routes/automation.ts` at `/api/marketplaces/automation`, toggle in web Settings → Marketplaces). Server mode: jobs run immediately, the extension's `/jobs/pending` returns nothing (still held open for the full wait), and its status-check claim gets `reason: "server_mode"`. Extension mode: extension first, server covers when it is offline (job grace period) or hasn't swept for 2h.

**Mercari email/password connect (no extension):** `services/marketplace/mercari-login.service.ts` logs in on Mercari's real login page inside a Browserbase remote browser (`BROWSERBASE_API_KEY`; routed through the user's own IPRoyal sticky session, so login and later publishing share one IP; session recording/logging off), handles Mercari's email-first form and the texted/emailed code (the live browser is parked in process memory per user for `MERCARI_LOGIN_CODE_WINDOW_MS`, default 5 min — single API instance), then saves the session exactly like the extension does via `saveMercariConnection` (`mercari-connection.ts`, also used by `/mercari/connect-token`). Password is never stored or logged. Routes: `routes/mercari-login.ts` at `/api/marketplaces/mercari/login` (`GET /config`, `POST /`, `POST /code`, `DELETE /`; 5 password attempts per user per 15 min). Web: the Mercari connect modal in `app/(dashboard)/marketplaces/page.tsx` shows the form when enabled, with the extension as an alternative. Test without Mercari or a remote browser: `pnpm --filter @repo/api mercari:login-check` (fake Mercari site + local Chromium).

**Sold detection:** how often every marketplace is checked is `SOLD_CHECK_INTERVAL_MINUTES` (`config/sold-check.ts`, default 720 = twice a day, min 15); the crons and the extension tick often and the per-user claim answers "not due" in between. eBay uses `GetMyeBaySelling` SoldList/UnsoldList (`EbayAdapter.getRecentSellingActivity`, ~2 calls/hour per store; `GetItem` only to confirm multi-quantity sales). Mercari/Poshmark from the server (`services/server-status-sweep.service.ts`, cron every 15 min, once per interval per user via the `lastPolledAt` claim) read the seller's sold FEED, never every item page: Mercari via the captured queries in `MERCARI_SOLD_FEED_QUERIES` (without it the run fails loudly), Poshmark via the closet sold filter (INFERENCE — hits are confirmed by the per-post GET; on failure a capped number of per-post reads). The 30-min `syncAll` skips EBAY/MERCARI/POSHMARK. Everything downstream of a sale is `handleSold()` in `sold-detection.service.ts`. Rollout tests: `apps/api/scripts/proxy/README.md` (`pnpm --filter @repo/api proxy:test …`; on the server, `/api/internal/proxy-tests/*`, which exists only while `PROXY_TEST_TOKEN` is set).

Publishing/cross-listing does not consume credits — it is unlimited on every plan. Credits are only spent on AI features (see the credit model above).

### Web frontend (`apps/web`)

Next.js App Router. All data fetching uses React Query (`@tanstack/react-query`). Forms use React Hook Form + Zod. Shared UI components come from `@repo/ui`; utility functions from `@repo/utils`.

Packages that need transpilation are listed in `next.config.ts` under `transpilePackages`.

**Route groups:**
```
src/app/(auth)/                          — login/, register/ pages
src/app/(dashboard)/
  dashboard/                             — main dashboard
  dashboard/marketplaces/               — marketplace catalog with API support status
  inventory/                             — inventory list
  inventory/new/                         — create inventory item
  inventory/[id]/                        — view inventory item
  inventory/[id]/edit/                   — edit inventory item (image upload + form)
  listings/                              — listings list
  listings/new/                          — create listing
  scan/                                  — AI photo scanner (standalone; not wired into inventory/listings)
  marketplaces/                          — marketplace connections management (OAuth flow)
  settings/
  settings/billing/                      — Stripe subscription & credit management
  settings/marketplaces/
  sync/
src/app/api/auth/[...all]/               — Better Auth proxy via toNextJsHandler
src/app/api/ebay/add-item/route.ts       — eBay AddItem XML-RPC endpoint (web-side)
```

**Key directories:**
```
src/hooks/       — use-inventory.ts, use-listings.ts, use-subscription.ts (React Query custom hooks)
src/lib/api.ts   — typed API client (inventoryApi, listingsApi, marketplacesApi, dashboardApi, syncApi, uploadApi, subscriptionApi)
src/lib/ebay/    — eBay client utilities (auth/EbayAuthClient, trading/EbayTradingClient, trading/addItemXml, trading/parseAddItemResponse, types/)
src/providers/   — providers.tsx (QueryClientProvider)
src/components/layout/  — sidebar.tsx
src/components/ui/      — web-local UI components (dialog, dropdown-menu, form, sheet, tabs, textarea, …)
```

`uploadApi.uploadImage(file)` — sends `FormData` to `POST /api/upload`, returns `{ url, key }`.

`subscriptionApi` — wraps `GET /api/subscriptions/current`, `POST /api/subscriptions/checkout`, `POST /api/subscriptions/portal`.

Note: `src/components/ui/` contains additional components (Dialog, DropdownMenu, Form, Sheet, Tabs, Textarea) beyond what `@repo/ui` exports. These are web-app-local and not shared.

### Mobile (`apps/mobile`)

Expo Router with tab-based navigation. Five tabs: home (index), inventory, listings, marketplaces, settings. React Query for data fetching. Mobile-specific API client at `src/lib/api.ts`.

```
app/(auth)/   — login.tsx, register.tsx, oauth-callback.tsx (checks auth state, redirects to tabs or back to login)
app/(tabs)/   — _layout.tsx, index.tsx, inventory.tsx, listings.tsx, marketplaces.tsx, settings.tsx
```

App metadata: name "Omventa". The Expo slug, scheme (`relist://`) and bundle ID/package (`com.relist.app`) still carry the legacy name — they are app-store/EAS identity, so change them only deliberately. Typed routes enabled via `experiments.typedRoutes`.

### Shared types (`packages/types`)

Exports all domain enums (mirrored from Prisma for use without importing `@repo/db`), API shapes (`PaginatedResponse<T>`, `ApiResponse<T>`, `PaginationQuery`), input types for creating/updating inventory and listings (`CreateInventoryItemInput`, `UpdateInventoryItemInput`, `CreateListingInput`, `UpdateListingInput`, `MarketplaceOAuthCallbackInput`), `DashboardStats`, `SyncEventSummary`, `MarketplaceCount`, `AuthUser`, `Dimensions`, and `SubscriptionInfo` (plan, status, `billingInterval`, `aiCredits`, `bonusAiCredits`, `monthlyAiCredits`, `inventoryLimit`, `inventoryUsed`, `trialEndsAt`, `isTrialing`, `isActive`).

Also exports `PlanType` and `SubscriptionStatus` enums mirroring the Prisma schema.

### Shared UI (`packages/ui`)

Exports: `Button`, `Badge`, `Card` (+ sub-components), `Input`, `Label`, `Select` (+ sub-components), `Separator`, and the `cn` classname utility.

### Shared utilities (`packages/utils`)

- **Pagination:** `getPaginationParams`, `buildPaginatedResponse` — used in every paginated API route
- **Currency:** `formatCurrency`, `centsToDecimal`, `decimalToCents` — all prices stored as cents (integers) in the DB
- **Marketplace:** `MARKETPLACE_LABELS`, `getMarketplaceLabel`
- **String:** `slugify`, `truncate`, `generateSku`
- **Date:** `formatRelativeDate`, `startOfMonth`
- **Error:** `getErrorMessage`
- **Validation:** `isValidEmail`, `isValidUrl`

## TypeScript

Strict mode is on everywhere (`strict: true`, `noUncheckedIndexedAccess: true`). API uses the `node` tsconfig; web uses `nextjs`; mobile uses `react-native`. Use `type` imports (`import type { … }`) — the ESLint rule enforces this.

## Prettier

Double quotes, semicolons, trailing commas, 100-char print width. `prettier-plugin-tailwindcss` auto-sorts Tailwind classes.

### Photo scanner (`/scan`)

Ported from the standalone resale-scanner app. The browser (`apps/web/src/lib/scanner/`) enhances the photo on canvas and cuts it into zoomed tiles; the API (`apps/api/src/services/scanner/`) holds the Gemini and eBay Browse keys. Three tiers (`PHOTO_SCAN_TIERS` in `config/plans.ts`): Quick = whole photo only (5 credits), Detailed = + 2×2 tiles (10), Deep = + 3×3 tiles (15). A scan is `POST /api/scan/start { tier }` (checks credits, returns a `scanId`) → one `/analyze` per region in parallel → one `/merge` to de-duplicate → `/ebay` for prices. `/analyze` takes multipart/form-data (fields `scanId`, `mode`, `labels` JSON array, then one JPEG file per view, ≤ 4 MB per request) — images are never sent as base64 by the browser; the API base64-encodes them only for Gemini. The tier's credits are charged once per scan, on its first successful region (`scan-session.ts` tracks this in memory, which assumes a single API instance). Clients only get generic error messages; Gemini/eBay details are logged.
