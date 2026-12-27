// Browserbase remote browsers — used where a real, stealthy Chrome matters: the Mercari
// email/password login and the Cloudflare fallback for Mercari GraphQL calls.
//
// Each session is routed through the user's OWN sticky residential proxy session (IPRoyal, see
// residential-proxy.ts) as a Browserbase "external" proxy, so the browser leaves from the same IP
// as that user's plain HTTP calls. That matters twice: an account seen from one steady IP looks
// normal, and Cloudflare's cf_clearance cookie is only honoured from the IP that earned it. With
// no residential proxy configured, Browserbase's built-in US residential proxy is used instead.
//
// Env:
//   BROWSERBASE_API_KEY      required to enable (Browserbase → Settings → API keys)
//   BROWSERBASE_PROJECT_ID   optional (inferred from the key when unset)
//   BROWSERBASE_REGION       optional: us-west-2 (default) | us-east-1 | eu-central-1 | ap-southeast-1
//   BROWSERBASE_VERIFIED     optional "true": Browserbase's verified-browser mode (plan-dependent)
//   BROWSERBASE_CLOUDFLARE_FALLBACK  "false" keeps the Cloudflare fallback on the local Chromium
//
// Sessions are never recorded or logged by Browserbase (recordSession/logSession off): the login
// flow types the user's Mercari password, which must not end up in a session replay.

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { PlaywrightProxyConfig } from "../proxy/residential-proxy";

const API = "https://api.browserbase.com/v1";

export function isBrowserbaseConfigured(): boolean {
  return !!process.env.BROWSERBASE_API_KEY?.trim();
}

/** Whether the Mercari Cloudflare fallback should run in Browserbase instead of local Chromium. */
export function useBrowserbaseForCloudflare(): boolean {
  return isBrowserbaseConfigured() && process.env.BROWSERBASE_CLOUDFLARE_FALLBACK !== "false";
}

export interface BrowserbaseSession {
  id: string;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** Disconnects and tells Browserbase to end the session (stops billing). Never throws. */
  close(): Promise<void>;
}

export interface OpenBrowserbaseOptions {
  /** The user's sticky residential proxy. Omit to use Browserbase's own US residential proxy. */
  proxy?: PlaywrightProxyConfig;
  /** Hard cap on the session's life, in seconds (Browserbase: 60–21600). */
  timeoutSeconds?: number;
  /** Non-sensitive tags shown in the Browserbase dashboard (string values only). */
  metadata?: Record<string, string>;
}

function headers(): Record<string, string> {
  return {
    "X-BB-API-Key": process.env.BROWSERBASE_API_KEY!.trim(),
    "Content-Type": "application/json",
  };
}

export async function openBrowserbaseSession(
  opts: OpenBrowserbaseOptions = {}
): Promise<BrowserbaseSession> {
  if (!isBrowserbaseConfigured()) throw new Error("Browserbase is not configured");

  const proxies = opts.proxy
    ? [
        {
          type: "external",
          server: opts.proxy.server,
          ...(opts.proxy.username ? { username: opts.proxy.username } : {}),
          ...(opts.proxy.password ? { password: opts.proxy.password } : {}),
        },
      ]
    : [{ type: "browserbase", geolocation: { country: "US" } }];

  const timeout = Math.min(21_600, Math.max(60, Math.ceil(opts.timeoutSeconds ?? 300)));
  const body = {
    ...(process.env.BROWSERBASE_PROJECT_ID?.trim()
      ? { projectId: process.env.BROWSERBASE_PROJECT_ID.trim() }
      : {}),
    ...(process.env.BROWSERBASE_REGION?.trim() ? { region: process.env.BROWSERBASE_REGION.trim() } : {}),
    timeout,
    proxies,
    browserSettings: {
      solveCaptchas: true,
      blockAds: true,
      recordSession: false,
      logSession: false,
      ...(process.env.BROWSERBASE_VERIFIED === "true" ? { verified: true } : {}),
    },
    ...(opts.metadata ? { userMetadata: opts.metadata } : {}),
  };

  const res = await fetch(`${API}/sessions`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    // Body may echo request fields but never the API key; trim it anyway.
    const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    throw new Error(`Browserbase session create failed (HTTP ${res.status}): ${text}`);
  }
  const session = (await res.json()) as { id: string; connectUrl: string };

  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 60_000 });
  } catch (err) {
    await releaseSession(session.id);
    throw err;
  }
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());

  let closed = false;
  return {
    id: session.id,
    browser,
    context,
    page,
    async close() {
      if (closed) return;
      closed = true;
      await browser.close().catch(() => {});
      await releaseSession(session.id);
    },
  };
}

async function releaseSession(id: string): Promise<void> {
  try {
    await fetch(`${API}/sessions/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ status: "REQUEST_RELEASE" }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    // The session still ends at its timeout; only billing for the remainder is at stake.
    console.warn(`[browserbase] release of session ${id} failed:`, (err as Error).message);
  }
}
