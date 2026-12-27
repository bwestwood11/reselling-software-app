// Residential proxy configuration (IPRoyal).
//
// Every server-side request to a marketplace that blocks datacenter IPs (Mercari, Poshmark) goes
// out through a US residential IP. Each (user, marketplace) pair gets its OWN sticky session, so a
// user's account is always seen from the same IP rather than a new one per request — IP churn on a
// logged-in account is one of the fastest ways to get it flagged. The same session also feeds the
// Browserbase remote browser (services/browser/browserbase.ts), so a user's logins, Cloudflare
// clearances and plain HTTP calls all leave from one IP.
//
// IPRoyal residential (sticky sessions up to 7 days). All optional — with none set, server-side
// proxying is simply off and nothing changes:
//   IPROYAL_USERNAME         from the IPRoyal dashboard (Residential → proxy access)
//   IPROYAL_PASSWORD         the plain password — targeting/session options are appended for you
//   IPROYAL_HOST             default geo.iproyal.com
//   IPROYAL_PORT             default 12321
//   IPROYAL_COUNTRY          default us
//   IPROYAL_STATE            optional US state name, e.g. california
//   IPROYAL_SESSION_LIFETIME default 7d (max 7d; one unit only, e.g. 24h, 3d)
//
// Legacy per-marketplace vars (MERCARI_PROXY_SERVER/USERNAME/PASSWORD) are still honoured as a
// fallback so an existing deployment keeps working — but they share one IP across all users.

import { createHash } from "crypto";
import { ProxyAgent } from "undici";
import type { MarketplaceType } from "@repo/db";

export interface PlaywrightProxyConfig {
  server: string;
  username?: string;
  password?: string;
}

interface ProxyProvider {
  host: string;
  port: number;
  country: string;
  /** Username + password for one sticky session (or a rotating IP when sessionKey is null). */
  credentials(sessionKey: string | null): { username: string; password: string };
  /** Log-safe summary — never includes a password. */
  describe(): string;
}

function iproyalProvider(): ProxyProvider | null {
  const username = process.env.IPROYAL_USERNAME?.trim();
  const password = process.env.IPROYAL_PASSWORD?.trim();
  if (!username || !password) return null;
  const host = process.env.IPROYAL_HOST?.trim() || "geo.iproyal.com";
  const port = Number(process.env.IPROYAL_PORT ?? 12321);
  const country = (process.env.IPROYAL_COUNTRY ?? "us").trim().toLowerCase();
  const state = process.env.IPROYAL_STATE?.trim().toLowerCase().replace(/\s+/g, "") || null;
  const lifetime = process.env.IPROYAL_SESSION_LIFETIME?.trim() || "7d";
  return {
    host,
    port,
    country,
    // IPRoyal takes its options in the PASSWORD: password_country-us_session-XXXXXXXX_lifetime-7d.
    // The session id must be exactly 8 alphanumeric characters.
    credentials(sessionKey) {
      let pw = password;
      if (country) pw += `_country-${country}`;
      if (state && country === "us") pw += `_state-${state}`;
      if (sessionKey) pw += `_session-${base62(sessionKey, 8)}_lifetime-${lifetime}`;
      return { username, password: pw };
    },
    describe: () =>
      `IPRoyal ${host}:${port} country=${country || "any"}${state ? ` state=${state}` : ""} lifetime=${lifetime}`,
  };
}

function activeProvider(): ProxyProvider | null {
  return iproyalProvider();
}

/** Hex digest → fixed-length [0-9A-Za-z] string (IPRoyal session ids are exactly 8 chars). */
function base62(hex: string, length: number): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let n = BigInt(`0x${hex}`);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[Number(n % 62n)];
    n /= 62n;
  }
  return out;
}

/**
 * LOCAL TESTING ONLY: PROXY_LOCAL_DIRECT=true sends "proxied" traffic straight from this machine
 * (a home connection is itself a residential IP), so the server-side marketplace flows can be
 * exercised before a proxy is bought. Ignored when NODE_ENV=production, so it can never send
 * marketplace traffic from a datacenter IP.
 */
export function isLocalDirectMode(): boolean {
  return process.env.PROXY_LOCAL_DIRECT === "true" && process.env.NODE_ENV !== "production";
}

/** True when a residential proxy is configured (or local-direct testing is on). */
export function isResidentialProxyConfigured(): boolean {
  return activeProvider() !== null || isLocalDirectMode();
}

/**
 * Stable session key for one user on one marketplace. The provider keeps the same exit IP for a
 * session for as long as it can; `rotation` lets us deliberately move a user to a fresh IP (e.g.
 * after the current one gets challenged) without changing the scheme.
 */
export function proxySessionId(userId: string, marketplace: MarketplaceType, rotation = 0): string {
  return createHash("sha256")
    .update(`${userId}:${marketplace}:${rotation}`)
    .digest("hex")
    .slice(0, 20);
}

export interface ProxyTarget {
  userId: string;
  marketplace: MarketplaceType;
  rotation?: number;
}

/** Proxy settings for a Playwright browser context, or undefined when no proxy is configured. */
export function getPlaywrightProxy(target: ProxyTarget): PlaywrightProxyConfig | undefined {
  const provider = activeProvider();
  if (provider) {
    const creds = provider.credentials(
      proxySessionId(target.userId, target.marketplace, target.rotation)
    );
    return { server: `http://${provider.host}:${provider.port}`, ...creds };
  }

  const server = process.env[`${target.marketplace}_PROXY_SERVER`];
  if (!server) return undefined;
  return {
    server,
    username: process.env[`${target.marketplace}_PROXY_USERNAME`] || undefined,
    password: process.env[`${target.marketplace}_PROXY_PASSWORD`] || undefined,
  };
}

// One ProxyAgent per sticky session — reusing it keeps the CONNECT tunnel (and so the exit IP)
// warm across a job's several requests. Bounded so a long-running process doesn't grow forever.
const agents = new Map<string, ProxyAgent>();
const MAX_AGENTS = 500;

/**
 * An undici dispatcher that tunnels through this user's sticky residential IP, or null when no
 * proxy is configured. Use with undici's OWN fetch (see proxy-fetch.ts).
 */
export function getProxyAgent(target: ProxyTarget): ProxyAgent | null {
  const provider = activeProvider();
  if (!provider) return null;

  const sessionId = proxySessionId(target.userId, target.marketplace, target.rotation);
  const key = sessionId;
  const existing = agents.get(key);
  if (existing) return existing;

  if (agents.size >= MAX_AGENTS) {
    const oldestKey = agents.keys().next().value;
    if (oldestKey) {
      void agents.get(oldestKey)?.close().catch(() => {});
      agents.delete(oldestKey);
    }
  }

  const { username, password } = provider.credentials(sessionId);
  const agent = new ProxyAgent({
    uri: `http://${provider.host}:${provider.port}`,
    token: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
  });
  agents.set(key, agent);
  return agent;
}

/** Human-readable summary for logs and test scripts — never includes the password. */
export function describeProxyConfig(): string {
  const provider = activeProvider();
  if (!provider) {
    return "Residential proxy not configured (set IPROYAL_USERNAME/IPROYAL_PASSWORD)";
  }
  return provider.describe();
}
