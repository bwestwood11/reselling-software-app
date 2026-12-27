// LOCAL TESTING ONLY. Marks an account on the DATABASE_URL database as email-verified with an
// active Full-Time trial, so it can list without the email code or Stripe checkout.
//   pnpm --filter @repo/api exec tsx scripts/proxy/local-activate.ts you@example.com
import "dotenv/config";
import { prisma } from "@repo/db";

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
  const email = process.argv[2];
  if (!email) throw new Error("Usage: local-activate.ts <email>");
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) throw new Error(`No account ${email} — register at http://localhost:3000/register first`);
  await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
  await prisma.subscription.upsert({
    where: { userId: user.id },
    update: { plan: "FULL_TIME", status: "TRIALING", aiCredits: 100, trialEndsAt: new Date(Date.now() + 7 * 86_400_000) },
    create: { userId: user.id, plan: "FULL_TIME", status: "TRIALING", aiCredits: 100, trialEndsAt: new Date(Date.now() + 7 * 86_400_000) },
  });
  console.log(`Activated ${email}: verified, Full-Time trial for 7 days.`);
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("ERROR:", e instanceof Error ? e.message : e);
  await prisma.$disconnect();
  process.exit(1);
});
