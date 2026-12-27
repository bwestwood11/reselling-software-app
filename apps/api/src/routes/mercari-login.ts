import type { FastifyInstance, FastifyReply } from "fastify";
import { requireAuth, requireActiveSubscription } from "../middleware/auth";
import {
  MercariLoginError,
  MercariLoginService,
  isMercariCredentialLoginEnabled,
} from "../services/marketplace/mercari-login.service";
import { MercariServerService } from "../services/marketplace/mercari-server.service";

// Connect Mercari with email + password (no extension). Mounted at /api/marketplaces/mercari/login.
//   GET    /config  → { enabled }
//   POST   /        { email, password } → { status: "connected" | "code_required", ... }
//   POST   /code    { code }            → { status: "connected", accountName }
//   DELETE /        cancel a half-finished login
//
// Passwords are passed straight to the login browser and never logged or stored.

const ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5; // password submissions per user per window — protects the Mercari account
const attempts = new Map<string, number[]>();

function allowAttempt(userId: string): boolean {
  const now = Date.now();
  const recent = (attempts.get(userId) ?? []).filter((t) => now - t < ATTEMPT_WINDOW_MS);
  if (recent.length >= MAX_ATTEMPTS) {
    attempts.set(userId, recent);
    return false;
  }
  recent.push(now);
  attempts.set(userId, recent);
  return true;
}

const STATUS: Record<MercariLoginError["code"], number> = {
  INVALID_CREDENTIALS: 400,
  INVALID_CODE: 400,
  NO_PENDING_LOGIN: 409,
  CHALLENGE: 422,
  PROVIDER_BLOCKED: 503,
  NOT_CONFIGURED: 503,
  BUSY: 429,
  UNEXPECTED: 502,
};

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof MercariLoginError) {
    return reply.status(STATUS[err.code]).send({ success: false, error: err.message, code: err.code });
  }
  return reply.status(500).send({ success: false, error: "Couldn't complete the Mercari login", code: "UNEXPECTED" });
}

export async function mercariLoginRoutes(fastify: FastifyInstance) {
  const pre = { preHandler: [requireAuth, requireActiveSubscription] };
  const service = new MercariLoginService(fastify.prisma);

  /** Best-effort: load delivery addresses right after connecting (used when publishing). */
  function refreshAddresses(userId: string) {
    if (!MercariServerService.isEnabled()) return;
    void (async () => {
      try {
        const { addresses } = await new MercariServerService(fastify.prisma).fetchDeliveryAddresses(userId);
        const conn = await fastify.prisma.marketplaceConnection.findUnique({
          where: { userId_marketplace: { userId, marketplace: "MERCARI" } },
          select: { metadata: true },
        });
        const meta = (conn?.metadata && typeof conn.metadata === "object" ? conn.metadata : {}) as object;
        await fastify.prisma.marketplaceConnection.update({
          where: { userId_marketplace: { userId, marketplace: "MERCARI" } },
          data: { metadata: { ...meta, addresses } as object },
        });
      } catch (err) {
        fastify.log.warn({ err }, "[mercari-login] address fetch after connect failed");
      }
    })();
  }

  fastify.get("/config", pre, async (_request, reply) => {
    return reply.send({ success: true, data: { enabled: isMercariCredentialLoginEnabled() } });
  });

  fastify.post("/", pre, async (request, reply) => {
    if (!isMercariCredentialLoginEnabled()) {
      return reply.status(503).send({
        success: false,
        error: "Email/password login for Mercari isn't available yet — use the extension for now",
        code: "NOT_CONFIGURED",
      });
    }
    const { email, password } = (request.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof email !== "string" || !email.includes("@") || typeof password !== "string" || !password) {
      return reply.status(400).send({ success: false, error: "Enter your Mercari email and password" });
    }
    const userId = request.user!.id;
    if (!allowAttempt(userId)) {
      return reply.status(429).send({
        success: false,
        error: "Too many login attempts — wait 15 minutes so Mercari doesn't lock your account",
        code: "BUSY",
      });
    }
    try {
      const result = await service.start(userId, email.trim(), password);
      if (result.status === "connected") refreshAddresses(userId);
      return reply.send({ success: true, data: result });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  fastify.post("/code", pre, async (request, reply) => {
    const { code } = (request.body ?? {}) as { code?: unknown };
    if (typeof code !== "string" || !/^\d{4,8}$/.test(code.replace(/\s+/g, ""))) {
      return reply.status(400).send({ success: false, error: "Enter the code Mercari sent you" });
    }
    const userId = request.user!.id;
    try {
      const result = await service.submitCode(userId, code);
      if (result.status === "connected") refreshAddresses(userId);
      return reply.send({ success: true, data: result });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  fastify.delete("/", pre, async (request, reply) => {
    service.cancel(request.user!.id);
    return reply.send({ success: true });
  });
}
