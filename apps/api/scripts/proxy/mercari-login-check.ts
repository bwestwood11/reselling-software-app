// Tests the Mercari email/password connect flow end to end against a FAKE Mercari login site
// served on localhost, driven by a local headless Chromium — no Mercari, no Browserbase.
// Real code under test: MercariLoginService (step detection, code parking, session capture)
// and saveMercariConnection (what ends up in the DB). Uses a throwaway user, deleted after.
//
//   pnpm --filter @repo/api exec tsx scripts/proxy/mercari-login-check.ts
//
// Accounts on the fake site: ok@test (logs straight in), code@test (asks for code 123456),
// bad@test (wrong password). /blocked/ serves Mercari's 403 page.

import "dotenv/config";
import { createServer } from "http";
import type { AddressInfo } from "net";

process.env.MERCARI_LOGIN_CODE_WINDOW_MS = "8000";

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail !== undefined ? ` — got ${JSON.stringify(detail)}` : ""}`);
}
const section = (t: string) => console.log(`\n▶ ${t}`);

const LOGIN_HTML = `<!doctype html><html><head><title>Login to Your Account | Mercari</title></head><body>
<main id="app">
  <form id="f" onsubmit="return false">
    <input id="email" name="email" type="email" data-testid="EmailInput">
    <button id="cont" type="button">Continue</button>
    <div id="pw" style="display:none">
      <input id="password" name="password" type="password" data-testid="PasswordInput">
      <button type="submit" data-testid="LoginSubmitButton" id="login">Log in</button>
    </div>
    <button type="button">Continue with Facebook</button>
    <p id="err"></p>
  </form>
</main>
<script>
  document.getElementById("cont").onclick = () => {
    document.getElementById("pw").style.display = "block";
    document.getElementById("cont").style.display = "none";
  };
  let codeStep = false;
  document.getElementById("login").onclick = async () => {
    if (codeStep) return; // like real Mercari: re-sending the password here gets a 403, never verifies
    const r = await fetch("/mock/auth", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: document.getElementById("email").value, password: document.getElementById("password").value }) });
    const d = await r.json();
    if (d.result === "ok") location.href = "/";
    else if (d.result === "invalid") document.getElementById("err").textContent = "Email address or password not valid.";
    else if (d.result === "code") {
      // Real Mercari keeps the password form and its "Log in" button on the page next to the code box.
      codeStep = true;
      const div = document.createElement("div");
      div.innerHTML = '<h2>Verify your login</h2><p>We sent a code to (***) ***-1234.</p>' +
        '<input name="code" id="code" type="tel"><button type="button">Resend code</button>' +
        '<button type="submit" id="verify" data-testid="VerifyPhoneMFAButton">Verify</button><p id="cerr"></p>';
      document.getElementById("f").appendChild(div);
      document.getElementById("verify").onclick = async () => {
        const r2 = await fetch("/v1/login", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: document.querySelector('input[name=code]').value }) });
        if (r2.status === 403) return; // Mercari's bot check: no message on the page
        const d2 = await r2.json();
        if (d2.ok) location.href = "/"; else document.getElementById("cerr").textContent = "That code is incorrect.";
      };
    }
  };
</script></body></html>`;

function startFakeMercari(): Promise<{ url: string; passwordsSeen: string[]; verifyCalls: () => number; close: () => void }> {
  const passwordsSeen: string[] = [];
  let blockVerifies = 0; // how many upcoming verify calls get a 403 (bot check)
  let verifyCalls = 0;
  const server = createServer((req, res) => {
    const authed = /(?:^|;\s*)msession=1/.test(req.headers.cookie ?? "");
    const json = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url.startsWith("/login")) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(LOGIN_HTML);
      }
      if (url.startsWith("/blocked")) {
        res.writeHead(403, { "content-type": "text/html" });
        return res.end("<title>403 — Forbidden | Mercari</title><h1>403</h1>");
      }
      if (url === "/mock/auth") {
        const { email, password } = JSON.parse(body || "{}");
        passwordsSeen.push(password);
        if (password !== "right-password") return json(200, { result: "invalid" });
        if (email === "ok@test") return json(200, { result: "ok" }, { "set-cookie": "msession=1; Path=/" });
        if (email === "code@test") return json(200, { result: "code" });
        if (email === "flaky@test") { blockVerifies = 1; return json(200, { result: "code" }); }
        if (email === "walled@test") { blockVerifies = 99; return json(200, { result: "code" }); }
        return json(200, { result: "invalid" });
      }
      if (url === "/v1/login") {
        verifyCalls++;
        if (blockVerifies > 0) { blockVerifies--; return json(403, { error: "forbidden" }); }
        const { code } = JSON.parse(body || "{}");
        return code === "123456"
          ? json(200, { ok: true }, { "set-cookie": "msession=1; Path=/" })
          : json(200, { ok: false });
      }
      if (url === "/v1/initialize") return json(200, authed ? { accessToken: "mock-access-token", csrf: "mock-csrf" } : {});
      if (url === "/v1/users/me") return authed ? json(200, { data: { id: 987654, name: "Mock Seller" } }) : json(401, {});
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>Mercari</title><h1>${authed ? "Welcome back" : "Home"}</h1>`);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://127.0.0.1:${port}`, passwordsSeen, verifyCalls: () => verifyCalls, close: () => server.close() });
    })
  );
}

async function main() {
  const { prisma } = await import("@repo/db");
  const { chromium } = await import("playwright");
  const svcMod = await import("../../src/services/marketplace/mercari-login.service");
  const { MercariLoginService, MercariLoginError, pendingLoginCount } = svcMod;

  const site = await startFakeMercari();
  const provider = {
    async open() {
      const browser = await chromium.launch({ headless: true });
      const page = await (await browser.newContext()).newPage();
      return { browser, page };
    },
  };
  const svc = new MercariLoginService(prisma, { provider, loginUrl: `${site.url}/login/`, settleMs: 6_000 });

  const user = await prisma.user.create({
    data: { name: "Login check", email: `local-check+login${Date.now()}@example.invalid`, emailVerified: true },
  });
  const conn = () =>
    prisma.marketplaceConnection.findUnique({ where: { userId_marketplace: { userId: user.id, marketplace: "MERCARI" } } });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
      return "none";
    } catch (e) {
      return e instanceof MercariLoginError ? e.code : `THREW ${(e as Error).message}`;
    }
  };

  try {
    section("Wrong password");
    check("rejected as INVALID_CREDENTIALS", (await codeOf(svc.start(user.id, "bad@test", "nope"))) === "INVALID_CREDENTIALS");
    check("nothing saved", (await conn()) === null);
    check("no browser left open", pendingLoginCount() === 0);

    section("Logs straight in (no code)");
    await prisma.marketplaceConnection.create({
      data: { userId: user.id, marketplace: "MERCARI", accessToken: "old", isActive: false, metadata: { automationMode: "extension", preferredShippingMethod: "x" } },
    });
    const r1 = await svc.start(user.id, "ok@test", "right-password");
    check("connected", r1.status === "connected", r1);
    check("account name captured", r1.status === "connected" && r1.accountName === "Mock Seller", r1);
    const c1 = await conn();
    const m1 = (c1?.metadata ?? {}) as Record<string, unknown>;
    check("token saved from /v1/initialize", c1?.accessToken === "mock-access-token", c1?.accessToken);
    check("connection active", c1?.isActive === true);
    check("account id saved", c1?.accountId === "987654", c1?.accountId);
    const cookies = JSON.parse(c1?.sessionCookies ?? "[]") as Array<{ name: string; value: string; domain: string }>;
    check("cookie jar saved in the extension's shape", cookies.some((c) => c.name === "msession" && c.value === "1" && !!c.domain), cookies);
    check("csrf saved", m1.csrfToken === "mock-csrf", m1.csrfToken);
    check("existing settings kept", m1.automationMode === "extension" && m1.preferredShippingMethod === "x", m1);
    check("marked as connected with credentials", m1.connectedVia === "credentials", m1.connectedVia);
    check("password not stored anywhere on the connection", !JSON.stringify(c1).includes("right-password"));

    section("Texted code");
    const r2 = await svc.start(user.id, "code@test", "right-password");
    check("asks for a code", r2.status === "code_required", r2);
    check("says where the code went", r2.status === "code_required" && r2.destination === "(***) ***-1234", r2);
    check("browser parked while waiting", pendingLoginCount() === 1);
    check("wrong code → INVALID_CODE", (await codeOf(svc.submitCode(user.id, "000000"))) === "INVALID_CODE");
    check("still waiting after a wrong code", pendingLoginCount() === 1);
    const r3 = await svc.submitCode(user.id, "123 456");
    check("right code (with a space) → connected", r3.status === "connected", r3);
    check("browser released", pendingLoginCount() === 0);

    section("Code edge cases");
    check("code with nothing pending → NO_PENDING_LOGIN", (await codeOf(svc.submitCode(user.id, "123456"))) === "NO_PENDING_LOGIN");
    await svc.start(user.id, "code@test", "right-password");
    svc.cancel(user.id);
    check("cancel releases the browser", pendingLoginCount() === 0);
    check("code after cancel → NO_PENDING_LOGIN", (await codeOf(svc.submitCode(user.id, "123456"))) === "NO_PENDING_LOGIN");

    await svc.start(user.id, "code@test", "right-password");
    const tries = [await codeOf(svc.submitCode(user.id, "111111")), await codeOf(svc.submitCode(user.id, "222222")), await codeOf(svc.submitCode(user.id, "333333"))];
    check("3 wrong codes → login abandoned", tries[2] === "INVALID_CODE" && pendingLoginCount() === 0, tries);

    await svc.start(user.id, "code@test", "right-password");
    console.log("        (waiting 9s for the 8s code window to lapse)");
    await new Promise((r) => setTimeout(r, 9_000));
    check("code window expired → browser closed", pendingLoginCount() === 0);
    check("late code → NO_PENDING_LOGIN", (await codeOf(svc.submitCode(user.id, "123456"))) === "NO_PENDING_LOGIN");

    await svc.start(user.id, "code@test", "right-password");
    const r4 = await svc.start(user.id, "ok@test", "right-password");
    check("starting again replaces a half-finished login", r4.status === "connected" && pendingLoginCount() === 0);

    section("Verify refused by Mercari's bot check");
    await svc.start(user.id, "flaky@test", "right-password");
    let calls = site.verifyCalls();
    const r5 = await svc.submitCode(user.id, "123456");
    check("403 on verify → retried with the same code → connected", r5.status === "connected", r5);
    check("verify was clicked twice", site.verifyCalls() - calls === 2, site.verifyCalls() - calls);

    await svc.start(user.id, "walled@test", "right-password");
    calls = site.verifyCalls();
    const walled = await svc.submitCode(user.id, "123456").catch((e: unknown) => e as InstanceType<typeof MercariLoginError>);
    check("always 403 → gives up after 3 clicks", site.verifyCalls() - calls === 3, site.verifyCalls() - calls);
    check("…reported as a block, not a wrong code", walled instanceof MercariLoginError && /blocked/i.test(walled.message), walled);
    check("…login kept so the user can resubmit", pendingLoginCount() === 1);
    svc.cancel(user.id);

    section("Blocked");
    const blocked = new MercariLoginService(prisma, { provider, loginUrl: `${site.url}/blocked/`, settleMs: 3_000 });
    check("Mercari 403 → PROVIDER_BLOCKED (not 'wrong password')", (await codeOf(blocked.start(user.id, "ok@test", "x"))) === "PROVIDER_BLOCKED");
  } catch (err) {
    // An exception mid-run must never end in "All checks passed".
    failures++;
    console.log(`  FAIL  run aborted — ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  } finally {
    await prisma.marketplaceConnection.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
    site.close();
    console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
    await prisma.$disconnect();
    process.exit(failures === 0 ? 0 : 1);
  }
}

main().catch((e) => {
  console.error("ERROR:", e);
  process.exit(1);
});
