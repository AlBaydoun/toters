/**
 * Create a staff account and print its one-time setup link.
 *
 *   npm run admin:create -w @liefero/api -- owner@liefero.de "Vorname Nachname" OWNER
 *
 * This is how the first owner gets in; after that, owners invite staff from the
 * admin console. The link sets a password and enrols the authenticator app; it
 * works once and expires after seven days. Treat the printed link like a
 * password: anyone who opens it first becomes that staff member.
 */
import { prisma } from "../src/lib/prisma.js";
import { env } from "../src/lib/env.js";
import { newToken, hash } from "../src/modules/onboarding.js";

const [email, name, role = "OWNER"] = process.argv.slice(2);
if (!email || !name || !["OWNER", "OPS", "SUPPORT"].includes(role)) {
  console.error('Usage: admin:create -- <email> "<name>" [OWNER|OPS|SUPPORT]');
  process.exit(1);
}

const token = newToken();
const admin = await prisma.adminUser.create({
  data: { email: email.toLowerCase(), name, role: role as "OWNER" | "OPS" | "SUPPORT" },
});
await prisma.accountSetupToken.create({
  data: { tokenHash: hash(token), kind: "ADMIN", subjectId: admin.id, expiresAt: new Date(Date.now() + 7 * 86_400_000) },
});
console.log(`Created ${role} ${admin.email}. Setup link (valid 7 days, single use):`);
console.log(`${env.ADMIN_WEB_URL}/setup#token=${encodeURIComponent(token)}`);
await prisma.$disconnect();
