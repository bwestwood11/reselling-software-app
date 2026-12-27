import type { PrismaClient } from "@repo/db";

/**
 * Saves a logged-in Mercari session as the user's MERCARI MarketplaceConnection. Shared by every
 * way of connecting (the extension's `/mercari/connect-token` and the server-side email/password
 * login) so the stored shape is identical and the rest of the app can't tell them apart.
 * Existing metadata (automation mode, preferences, addresses) is merged, never overwritten.
 */
export interface MercariSessionInput {
  accessToken: string;
  /** Chrome-extension cookie shape: { name, value, domain, path, secure, httpOnly, sameSite, expirationDate? } */
  cookies?: unknown[];
  csrfToken?: string | null;
  accountId?: string | null;
  accountName?: string | null;
  addresses?: unknown[];
  /** Extra metadata keys to merge (e.g. how the connection was made). */
  extraMetadata?: Record<string, unknown>;
}

function parseMeta(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

export async function saveMercariConnection(db: PrismaClient, userId: string, input: MercariSessionInput) {
  const cookiesJson =
    Array.isArray(input.cookies) && input.cookies.length > 0 ? JSON.stringify(input.cookies) : undefined;

  const existing = await db.marketplaceConnection.findUnique({
    where: { userId_marketplace: { userId, marketplace: "MERCARI" } },
    select: { metadata: true },
  });
  const meta: Record<string, unknown> = { ...parseMeta(existing?.metadata), ...(input.extraMetadata ?? {}) };
  if (input.csrfToken) meta.csrfToken = input.csrfToken;
  if (Array.isArray(input.addresses)) meta.addresses = input.addresses;
  const metadata = Object.keys(meta).length > 0 ? meta : undefined;

  return db.marketplaceConnection.upsert({
    where: { userId_marketplace: { userId, marketplace: "MERCARI" } },
    update: {
      accessToken: input.accessToken,
      ...(cookiesJson !== undefined ? { sessionCookies: cookiesJson } : {}),
      ...(metadata !== undefined ? { metadata: metadata as object } : {}),
      accountId: input.accountId ?? null,
      accountName: input.accountName ?? null,
      isActive: true,
      expiresAt: null,
    },
    create: {
      userId,
      marketplace: "MERCARI",
      accessToken: input.accessToken,
      sessionCookies: cookiesJson ?? null,
      ...(metadata !== undefined ? { metadata: metadata as object } : {}),
      accountId: input.accountId ?? null,
      accountName: input.accountName ?? null,
    },
  });
}
