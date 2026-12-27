// Connect Mercari with email + password — no extension.
//
// The login runs in a Browserbase remote stealth browser (`BROWSERBASE_API_KEY`), routed through
// the user's own sticky US residential proxy session (IPRoyal), so Mercari sees the login from the
// same IP that later publishes for that user. Browserbase clears Cloudflare's "verify you're a
// human" and reCAPTCHA. The password is typed into Mercari's own login page once and never stored. When
// Mercari asks for a texted/emailed code, the live browser is parked in memory (per user, a few
// minutes) until the user submits it from Omventa. On success the session is captured exactly
// like the extension captures it (`/v1/initialize` token + cookie jar) and saved through
// `saveMercariConnection`, so everything downstream (publish, delist, sold checks) is unchanged.
//
// Caveats: parked sessions live in this process's memory (single API instance; a restart drops
// in-progress code prompts). Mercari refusing the connection outright (403) surfaces as
// PROVIDER_BLOCKED, not as "wrong password".

import type { PrismaClient } from "@repo/db";
import type { Browser, Page } from "playwright";
import { saveMercariConnection } from "./mercari-connection";
import { getPlaywrightProxy } from "../proxy/residential-proxy";
import { isBrowserbaseConfigured, openBrowserbaseSession } from "../playwright/browserbase";

export const MERCARI_LOGIN_URL = "https://www.mercari.com/login/";
const CODE_WINDOW_MS = Number(process.env.MERCARI_LOGIN_CODE_WINDOW_MS ?? 5 * 60_000);
const MAX_CONCURRENT_LOGINS = Number(process.env.MERCARI_LOGIN_MAX_CONCURRENT ?? 5);
const MAX_CODE_ATTEMPTS = 3;
/** Extra Verify clicks when Mercari's bot check answers the code with a 403 (same code). */
const VERIFY_BLOCK_RETRIES = 2;

// ── Errors (each maps to a distinct message in the route) ────────────────────────────────

export class MercariLoginError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_CREDENTIALS"
      | "INVALID_CODE"
      | "NO_PENDING_LOGIN"
      | "PROVIDER_BLOCKED"
      | "CHALLENGE"
      | "NOT_CONFIGURED"
      | "BUSY"
      | "UNEXPECTED"
  ) {
    super(message);
    this.name = "MercariLoginError";
  }
}

export type MercariLoginResult =
  | { status: "connected"; accountName: string | null }
  | { status: "code_required"; destination: string | null; expiresAt: string };

// ── Browser provider (swappable so the flow can be tested against a local mock site) ─────

export interface OpenedLoginBrowser {
  browser: Browser;
  page: Page;
  /** Ends the remote session. Defaults to browser.close(). */
  close?: () => Promise<void>;
}

export interface LoginBrowserProvider {
  open(userId: string): Promise<OpenedLoginBrowser>;
}

export const browserbaseProvider: LoginBrowserProvider = {
  async open(userId) {
    const session = await openBrowserbaseSession({
      // Same sticky IP this user's Mercari publishing uses (undefined → Browserbase's US proxy).
      proxy: getPlaywrightProxy({ userId, marketplace: "MERCARI" }),
      // Long enough to log in, wait out the code window, and finish.
      timeoutSeconds: CODE_WINDOW_MS / 1000 + 300,
      metadata: { purpose: "mercari-login" },
    });
    return { browser: session.browser, page: session.page, close: session.close };
  },
};

/** Browserbase when configured, else null (not set up). */
function defaultProvider(): LoginBrowserProvider | null {
  return isBrowserbaseConfigured() ? browserbaseProvider : null;
}

const notConfiguredProvider: LoginBrowserProvider = {
  async open() {
    throw new MercariLoginError("Email/password login isn't set up", "NOT_CONFIGURED");
  },
};

export function isMercariCredentialLoginEnabled(): boolean {
  return process.env.MERCARI_CREDENTIAL_LOGIN !== "false" && defaultProvider() !== null;
}

// ── Parked sessions awaiting a verification code ─────────────────────────────────────────

interface PendingLogin {
  close: () => Promise<void>;
  page: Page;
  expiresAt: number;
  timer: NodeJS.Timeout;
  codeAttempts: number;
  /** A code is being checked right now — expiry waits for it instead of closing the browser. */
  busy: boolean;
  /** Mercari error responses seen since the last code submit (status method path). */
  errors: string[];
}

const pending = new Map<string, PendingLogin>();
let active = 0;

async function closeQuietly(close: () => Promise<void>) {
  await close().catch(() => {});
}

function expirePending(userId: string) {
  const p = pending.get(userId);
  if (!p) return;
  if (p.busy) {
    p.timer = setTimeout(() => expirePending(userId), 5_000); // let the in-flight check finish
    p.timer.unref?.();
    return;
  }
  clearPending(userId);
}

function clearPending(userId: string) {
  const p = pending.get(userId);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(userId);
  void closeQuietly(p.close);
}

/** For tests / shutdown. */
export function pendingLoginCount() {
  return pending.size;
}

// ── In-page scripts (strings, not functions: tsx/esbuild can inject helpers that don't exist
//    in the page when a function is serialized) ─────────────────────────────────────────

const SEL = {
  email: 'input[name="email"], input[type="email"], input#email',
  password: 'input[name="password"], input[type="password"], input#password',
  code: 'input[name="code"], input[autocomplete="one-time-code"], input[name="verificationCode"], input[name="otp"]',
};

/** What the page is showing right now. Never reads input values. */
const OUTCOME_SCRIPT = `(() => {
  const text = (document.body && document.body.innerText || "").replace(/\\s+/g, " ");
  const q = (s) => document.querySelector(s);
  if (/(?:code|verification)[^.]{0,30}(?:is )?(?:incorrect|invalid|wrong|not valid|expired)|(?:incorrect|invalid|wrong) (?:code|verification)/i.test(text)) {
    return { kind: "invalid" };
  }
  if (q(${JSON.stringify(SEL.code)})) {
    const m = text.match(/(?:sent|send)[^.]*?(?:to|at)\\s+([^.\\s][^.]{2,60}?)(?:\\.|$)/i);
    return { kind: "code", destination: m ? m[1].trim() : null };
  }
  if (/password (?:is )?(?:not valid|incorrect|invalid)|email address or password|invalid (?:email|credentials)|couldn.t find an account/i.test(text)) {
    return { kind: "invalid" };
  }
  if (/too many (?:attempts|requests)|temporarily locked|try again later/i.test(text)) {
    return { kind: "locked" };
  }
  if (q('iframe[src*="recaptcha"][src*="bframe"], iframe[title*="challenge" i], .cf-turnstile, [data-hcaptcha-widget-id]')) {
    return { kind: "challenge" };
  }
  if (!location.pathname.startsWith("/login") && !location.pathname.startsWith("/signup") && !/verify|mfa|two-factor/i.test(location.pathname)) {
    return { kind: "loggedin" };
  }
  return { kind: "none" };
})()`;

/** Snapshot for diagnosing an unrecognised page — structure only, never field values. */
const DIAG_SCRIPT = `(() => ({
  url: location.href,
  title: document.title,
  text: (document.body && document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 400),
  alerts: Array.from(document.querySelectorAll('[role="alert"], [aria-live], [class*="rror"], [data-testid*="rror"]'))
    .map((e) => (e.textContent || "").trim().slice(0, 120)).filter(Boolean).slice(0, 6),
  inputs: Array.from(document.querySelectorAll("input")).map((i) => ({ name: i.name, type: i.type, id: i.id, ac: i.autocomplete })).slice(0, 15),
  buttons: Array.from(document.querySelectorAll("button")).map((b) => ({ text: (b.textContent || "").trim().slice(0, 40), type: b.getAttribute("type"), testid: b.getAttribute("data-testid") })).slice(0, 15),
}))()`;

/** Clicks the visible submit-ish button whose text matches `pattern`. Returns its text or null. */
function clickButtonScript(pattern: string) {
  return `(() => {
    const re = new RegExp(${JSON.stringify(pattern)}, "i");
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const btns = Array.from(document.querySelectorAll("button, [role=button], input[type=submit]"))
      .filter((b) => visible(b) && !b.disabled && !/facebook|apple|google/i.test(b.textContent || ""));
    // The code screen keeps the password form (and its "Log in" button) on the page: the
    // verify button must win whenever we're submitting a code.
    const b = btns.find((x) => /verify|mfa/i.test(x.getAttribute("data-testid") || "") && re.test("verify"))
      || btns.find((x) => x.getAttribute("data-testid") === "LoginSubmitButton" && re.test("log in"))
      || btns.find((x) => x.getAttribute("data-testid") === "ContinueButton" && re.test("continue"))
      || btns.find((x) => re.test((x.textContent || x.value || "").trim()));
    if (!b) return null;
    b.click();
    return (b.textContent || b.value || "").trim().slice(0, 40);
  })()`;
}

const SESSION_SCRIPT = `(async () => {
  let init = null, me = null;
  try { const r = await fetch("/v1/initialize", { credentials: "include" }); if (r.ok) init = await r.json(); } catch {}
  try { const r = await fetch("/v1/users/me", { credentials: "include" }); if (r.ok) me = await r.json(); } catch {}
  let accountId = null, accountName = null;
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith("ab.storage.userId.")) continue;
      const m = String((JSON.parse(localStorage.getItem(k) || "{}") || {}).v || "").match(/^g:(\\d+)\\|/);
      if (m) { accountId = m[1]; break; }
    }
  } catch {}
  const d = me && (me.data || me);
  if (d && d.id != null) accountId = String(d.id);
  if (d && d.name) accountName = d.name;
  return { accessToken: init && init.accessToken || null, csrf: init && init.csrf || null, accountId, accountName };
})()`;

// ── Service ──────────────────────────────────────────────────────────────────────────────

type Outcome =
  | { kind: "code"; destination: string | null }
  | { kind: "invalid" | "locked" | "challenge" | "loggedin" | "none" };

export interface MercariLoginOptions {
  provider?: LoginBrowserProvider;
  loginUrl?: string;
  /** How long to wait for the page to settle after a submit. */
  settleMs?: number;
}

export class MercariLoginService {
  private readonly provider: LoginBrowserProvider;
  private readonly loginUrl: string;
  private readonly settleMs: number;

  constructor(
    private readonly db: PrismaClient,
    opts: MercariLoginOptions = {}
  ) {
    this.provider = opts.provider ?? defaultProvider() ?? notConfiguredProvider;
    this.loginUrl = opts.loginUrl ?? MERCARI_LOGIN_URL;
    this.settleMs = opts.settleMs ?? 20_000;
  }

  /** Step 1: email + password. Connected straight away, or parked waiting for a code. */
  async start(userId: string, email: string, password: string): Promise<MercariLoginResult> {
    clearPending(userId); // a fresh attempt replaces any half-finished one
    if (active >= MAX_CONCURRENT_LOGINS) {
      throw new MercariLoginError("Too many logins in progress — try again in a minute", "BUSY");
    }
    active++;
    let close: (() => Promise<void>) | null = null;
    let parked = false;
    try {
      const opened = await this.provider.open(userId);
      const browser = opened.browser;
      close = opened.close ?? (() => browser.close());
      const page = opened.page;

      await this.openLoginForm(page);
      await page.fill(SEL.email, email);

      // Mercari has shown both a one-page form and an email-first form. Handle either.
      if (!(await page.locator(SEL.password).first().isVisible().catch(() => false))) {
        await page.evaluate(clickButtonScript("^(continue|next)$"));
        await page.waitForSelector(SEL.password, { state: "visible", timeout: 20_000 }).catch(() => {});
      }
      if (!(await page.locator(SEL.password).first().isVisible().catch(() => false))) {
        // Some flows go straight to a code after the email step.
        const early = await this.waitForOutcome(page);
        if (early.kind !== "code") throw await this.unexpected(page, "no password field after email");
        return this.park(userId, close, page, early.destination, () => (parked = true));
      }
      await page.locator(SEL.password).first().fill(password, { timeout: 15_000 });

      const clicked = await page.evaluate(clickButtonScript("^(log ?in|sign ?in|continue)$"));
      if (!clicked) await page.press(SEL.password, "Enter");

      const outcome = await this.waitForOutcome(page);
      switch (outcome.kind) {
        case "loggedin":
          return await this.finish(userId, page);
        case "code":
          return this.park(userId, close, page, outcome.destination, () => (parked = true));
        case "invalid":
          throw new MercariLoginError("Mercari didn't accept that email or password", "INVALID_CREDENTIALS");
        case "locked":
          throw new MercariLoginError(
            "Mercari has temporarily locked logins for this account — wait a while, then try again",
            "INVALID_CREDENTIALS"
          );
        case "challenge":
          throw new MercariLoginError("Mercari asked for an extra human check we couldn't complete", "CHALLENGE");
        default:
          throw await this.unexpected(page, "no recognisable result after submitting the password");
      }
    } catch (err) {
      throw this.normalize(err);
    } finally {
      active--;
      if (close && !parked) await closeQuietly(close);
    }
  }

  /** Step 2: the verification code Mercari texted or emailed. */
  async submitCode(userId: string, code: string): Promise<MercariLoginResult> {
    const p = pending.get(userId);
    if (!p || Date.now() > p.expiresAt) {
      clearPending(userId);
      throw new MercariLoginError("That login expired — enter your email and password again", "NO_PENDING_LOGIN");
    }
    if (p.busy) throw new MercariLoginError("Still checking your last code — one moment", "BUSY");
    const digits = code.replace(/\s+/g, "");
    p.codeAttempts++;
    p.busy = true;
    try {
      const entry = await this.enterCode(p.page, digits);
      // Mercari's bot check sometimes answers the verify call with a 403 even for the right code;
      // the same code usually goes through on a later click. Retry those (never a code the page
      // itself called invalid) before bothering the user.
      const loginBlocked = () => p.errors.some((e) => /^(403|429) POST \/v1\/login/.test(e));
      let clicked: string | null = null;
      let outcome: Outcome = { kind: "none" };
      for (let tryNo = 0; tryNo <= VERIFY_BLOCK_RETRIES; tryNo++) {
        if (tryNo > 0) {
          console.warn(`[mercari-login] verify got 403 — retrying (${tryNo}/${VERIFY_BLOCK_RETRIES})`);
          await p.page.waitForTimeout(3_000 + tryNo * 2_000);
          if (!(await this.codeStillEntered(p.page, digits))) await this.enterCode(p.page, digits);
        }
        p.errors.length = 0;
        clicked = await p.page.evaluate(clickButtonScript("^(verify|submit|confirm|next)$"));
        if (!clicked) await p.page.keyboard.press("Enter");
        outcome = await this.waitForOutcome(p.page, { ignoreCodeField: true, stopWhen: loginBlocked });
        if (outcome.kind === "loggedin" || outcome.kind === "invalid" || !loginBlocked()) break;
      }
      if (outcome.kind !== "loggedin") {
        // Structure only — never the code or any field value.
        const diag = await p.page.evaluate(DIAG_SCRIPT).catch(() => null);
        console.warn(
          `[mercari-login] code not accepted: outcome=${outcome.kind} entry=${entry} clicked=${JSON.stringify(clicked)}` +
            ` errors=${JSON.stringify(p.errors)} page=${JSON.stringify(diag)}`
        );
      }
      if (outcome.kind === "loggedin") {
        const result = await this.finish(userId, p.page);
        clearPending(userId);
        return result;
      }
      if (outcome.kind === "code" || outcome.kind === "invalid" || outcome.kind === "none") {
        if (p.codeAttempts >= MAX_CODE_ATTEMPTS) {
          clearPending(userId);
          throw new MercariLoginError("Too many wrong codes — start the login again", "INVALID_CODE");
        }
        // Back on the plain login page means Mercari's code prompt itself timed out.
        if (p.page.url().includes("/login") && !(await p.page.locator(SEL.code).count())) {
          clearPending(userId);
          throw new MercariLoginError("Mercari's code prompt expired — log in again", "NO_PENDING_LOGIN");
        }
        // The page never said "invalid" but Mercari refused a request: that's a block, not a typo.
        if (outcome.kind !== "invalid" && p.errors.some((e) => /^(403|429)/.test(e))) {
          throw new MercariLoginError(
            "Mercari blocked the code check from this connection — wait a minute and submit the code again",
            "INVALID_CODE"
          );
        }
        throw new MercariLoginError("That code didn't work — check it and try again", "INVALID_CODE");
      }
      clearPending(userId);
      throw await this.unexpected(p.page, `after code: ${outcome.kind}`);
    } catch (err) {
      const e = this.normalize(err);
      if (e.code !== "INVALID_CODE") clearPending(userId);
      throw e;
    } finally {
      p.busy = false;
    }
  }

  cancel(userId: string) {
    clearPending(userId);
  }

  // ── internals ──

  /**
   * Types the code into Mercari's code field(s). Handles one field, or one box per digit (only
   * VISIBLE inputs count — a hidden mirror input must not swallow the code). Typing with the
   * keyboard, not fill(), so React's per-keystroke handlers (auto-advance between boxes) fire.
   * Returns a short log-safe description of what was done.
   */
  private async enterCode(page: Page, digits: string): Promise<string> {
    const all = page.locator(SEL.code);
    const visible: number[] = [];
    const n = await all.count();
    for (let i = 0; i < n; i++) if (await all.nth(i).isVisible().catch(() => false)) visible.push(i);
    if (!visible.length) return `no visible code input (${n} total)`;

    if (visible.length > 1) {
      // One box per digit: click the first and type — the page moves focus box to box.
      await all.nth(visible[0]!).click();
      await page.keyboard.type(digits, { delay: 90 });
      return `typed into ${visible.length} boxes`;
    }
    const box = all.nth(visible[0]!);
    await box.click();
    await box.fill("");
    await page.keyboard.type(digits, { delay: 60 });
    const len = ((await box.inputValue().catch(() => "")) || "").replace(/\s+/g, "").length;
    return `typed into 1 field, value length ${len}/${digits.length}`;
  }

  private park(
    userId: string,
    close: () => Promise<void>,
    page: Page,
    destination: string | null,
    markParked: () => void
  ): MercariLoginResult {
    const expiresAt = Date.now() + CODE_WINDOW_MS;
    const timer = setTimeout(() => expirePending(userId), CODE_WINDOW_MS);
    timer.unref?.();
    const errors: string[] = [];
    const loginHost = new URL(this.loginUrl).host;
    // Mercari's own 4xx/5xx answers while the code is checked — the real reason a code "fails".
    page.on("response", (r) => {
      if (r.status() < 400) return;
      const u = new URL(r.url());
      if (u.host !== loginHost && !u.host.endsWith(".mercari.com")) return;
      if (errors.length >= 15) return;
      const line = `${r.status()} ${r.request().method()} ${u.pathname}`;
      if (u.pathname !== "/v1/login") return void errors.push(line);
      // For the login call itself, record WHY Mercari refused: its error body, plus the request's
      // field NAMES (never values — they include the password and code).
      let fields = "";
      try {
        const body = JSON.parse(r.request().postData() || "{}") as Record<string, unknown>;
        fields = Object.keys(body).join(",");
      } catch {
        fields = "(not json)";
      }
      const hdrs = Object.keys(r.request().headers()).filter((h) => /captcha|token|csrf|x-/i.test(h)).join(",");
      errors.push(line);
      void r
        .text()
        .then((t) => errors.push(`  body=${t.replace(/\s+/g, " ").slice(0, 300)} fields=[${fields}] hdrs=[${hdrs}]`))
        .catch(() => {});
    });
    pending.set(userId, { close, page, expiresAt, timer, codeAttempts: 0, busy: false, errors });
    markParked();
    return { status: "code_required", destination, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** True when the (single) visible code field still holds all the digits. Never logs the value. */
  private async codeStillEntered(page: Page, digits: string): Promise<boolean> {
    const boxes = page.locator(SEL.code);
    const n = await boxes.count();
    let joined = "";
    for (let i = 0; i < n; i++) {
      if (await boxes.nth(i).isVisible().catch(() => false)) joined += await boxes.nth(i).inputValue().catch(() => "");
    }
    return joined.replace(/\s+/g, "") === digits;
  }

  private async waitForOutcome(
    page: Page,
    opts: { ignoreCodeField?: boolean; stopWhen?: () => boolean } = {}
  ): Promise<Outcome> {
    const deadline = Date.now() + this.settleMs;
    let last: Outcome = { kind: "none" };
    // After a code submit the code field is still there for a moment; give the page a beat.
    if (opts.ignoreCodeField) await page.waitForTimeout(1_500);
    while (Date.now() < deadline) {
      try {
        last = (await page.evaluate(OUTCOME_SCRIPT)) as Outcome;
      } catch {
        last = { kind: "none" }; // navigation mid-evaluate: progress, keep polling
      }
      if (last.kind !== "none" && !(opts.ignoreCodeField && last.kind === "code")) return last;
      // Give a just-refused request a moment to show its own message (e.g. "invalid code") first.
      if (opts.stopWhen?.()) {
        await page.waitForTimeout(1_500);
        const after = (await page.evaluate(OUTCOME_SCRIPT).catch(() => last)) as Outcome;
        return after.kind === "code" ? last : after;
      }
      await page.waitForTimeout(750);
    }
    return last;
  }

  private async finish(userId: string, page: Page): Promise<MercariLoginResult> {
    // Make sure we're on mercari.com proper so the in-page fetches carry the session cookies.
    if (!new URL(page.url()).pathname.match(/^\/($|mypage|home)/)) {
      await page.goto(new URL("/", page.url()).toString(), { waitUntil: "domcontentloaded" }).catch(() => {});
    }
    const s = (await page.evaluate(SESSION_SCRIPT)) as {
      accessToken: string | null;
      csrf: string | null;
      accountId: string | null;
      accountName: string | null;
    };
    if (!s.accessToken) throw await this.unexpected(page, "logged in but /v1/initialize returned no token");

    const cookies = (await page.context().cookies()).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite === "None" ? "no_restriction" : c.sameSite.toLowerCase(),
      ...(c.expires > 0 ? { expirationDate: c.expires } : {}),
    }));

    await saveMercariConnection(this.db, userId, {
      accessToken: s.accessToken,
      cookies,
      csrfToken: s.csrf,
      accountId: s.accountId,
      accountName: s.accountName,
      extraMetadata: { connectedVia: "credentials", connectedAt: new Date().toISOString() },
    });
    return { status: "connected", accountName: s.accountName };
  }

  /**
   * Loads the login page until the email field shows. Mercari often answers a cookie-less first
   * visit with its own client-rendered "403 — Forbidden" page (the HTTP status is 200; the app's
   * /v1/initialize call is what gets the 403). A reload, now carrying the cookies from the first
   * hit, usually gets the real form — measured on IPRoyal IPs, one reload cleared every case.
   */
  private async openLoginForm(page: Page) {
    const MAX_LOADS = 4;
    for (let load = 1; load <= MAX_LOADS; load++) {
      const res = await page.goto(this.loginUrl, { waitUntil: "domcontentloaded", timeout: 90_000 });
      const status = res?.status() ?? 0;
      const seen = await Promise.race([
        page.waitForSelector(SEL.email, { timeout: 30_000 }).then(() => "form" as const),
        page
          .waitForFunction("/403|forbidden|access denied/i.test(document.title)", null, { timeout: 30_000 })
          .then(() => "blocked" as const),
      ]).catch(() => "timeout" as const);
      if (seen === "form") return;
      if (seen === "timeout" && status !== 403) {
        throw await this.unexpected(page, "login page showed no email field");
      }
      const again = load < MAX_LOADS;
      console.warn(`[mercari-login] login page blocked (load ${load}/${MAX_LOADS}, HTTP ${status})${again ? " — reloading" : ""}`);
      if (again) await page.waitForTimeout(2_000 + load * 1_500);
    }
    throw new MercariLoginError(
      "Mercari is refusing logins from this connection right now — try again in a few minutes",
      "PROVIDER_BLOCKED"
    );
  }

  private async unexpected(page: Page, what: string) {
    const diag = await page.evaluate(DIAG_SCRIPT).catch(() => null);
    console.error(`[mercari-login] unexpected page (${what}):`, JSON.stringify(diag));
    return new MercariLoginError("Mercari's login page didn't respond the way we expected — try again", "UNEXPECTED");
  }

  private normalize(err: unknown): MercariLoginError {
    if (err instanceof MercariLoginError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[mercari-login] failed:", msg.slice(0, 500));
    return new MercariLoginError("Couldn't complete the Mercari login — try again", "UNEXPECTED");
  }
}
