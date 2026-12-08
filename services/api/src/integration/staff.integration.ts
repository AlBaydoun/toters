import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../lib/prisma.js";
import { buildServer } from "../server.js";
import { codeAt, stepAt } from "../lib/totp.js";
import { newToken, hash } from "../modules/onboarding.js";
import { createAdmin } from "./fixtures.js";

/**
 * Staff accounts: these can refund money and let traders sell, so sign-in
 * needs a second factor, and access ends the moment an account is disabled.
 */

const enabled = Boolean(process.env.DATABASE_URL);
const suffix = `staff-${Date.now().toString(36)}`;
type App = Awaited<ReturnType<typeof buildServer>>;
let app: App;

before(async () => {
  if (enabled) app = await buildServer();
});
after(async () => {
  if (!enabled) return;
  await app.close();
  await prisma.$disconnect();
});

const post = (url: string, payload: unknown, token?: string) =>
  app.inject({ method: "POST", url, payload: payload as never, headers: token ? { authorization: `Bearer ${token}` } : {} });
const get = (url: string, token: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });

/** Invite, enrol the authenticator, set a password. Returns the secret. */
async function enrol(email: string, role: "OWNER" | "OPS" | "SUPPORT", password: string) {
  const admin = await prisma.adminUser.create({ data: { email, name: "Test", role } });
  const token = newToken();
  await prisma.accountSetupToken.create({
    data: { tokenHash: hash(token), kind: "ADMIN", subjectId: admin.id, expiresAt: new Date(Date.now() + 86_400_000) },
  });

  const setup = await post("/v1/auth/setup-totp", { token });
  assert.equal(setup.statusCode, 200, setup.body);
  const { secret, otpauthUri } = setup.json() as { secret: string; otpauthUri: string };
  assert.match(otpauthUri, /^otpauth:\/\/totp\//);
  assert.equal((await post("/v1/auth/setup-totp", { token })).json().secret, secret, "a reload shows the same secret");

  const wrong = await post("/v1/auth/setup-password", { token, password, totpCode: "000000" });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error.code, "TOTP_INVALID", "a mistyped code does not use up the link");

  // The code from the step before now: login below uses the current step,
  // which must be later than any step already consumed.
  const ok = await post("/v1/auth/setup-password", { token, password, totpCode: codeAt(secret, stepAt(Date.now()) - 1) });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await post("/v1/auth/setup-password", { token, password, totpCode: codeAt(secret, stepAt(Date.now())) })).statusCode, 400);
  return { id: admin.id, secret };
}

test("staff sign-in needs the password and a fresh code; codes cannot be replayed", { skip: !enabled }, async () => {
  const email = `owner-${suffix}@example.invalid`;
  const { secret } = await enrol(email, "OWNER", "ein-langes-admin-passwort");

  const noCode = await post("/v1/auth/admin/login", { email, password: "ein-langes-admin-passwort", code: "123456" });
  assert.equal(noCode.statusCode, 401);

  const code = codeAt(secret, stepAt(Date.now()));
  const login = await post("/v1/auth/admin/login", { email, password: "ein-langes-admin-passwort", code });
  assert.equal(login.statusCode, 200, login.body);
  assert.equal(login.json().admin.role, "OWNER");

  const replay = await post("/v1/auth/admin/login", { email, password: "ein-langes-admin-passwort", code });
  assert.equal(replay.statusCode, 401, "the same code cannot open a second session");

  const me = await get("/v1/admin/me", login.json().accessToken);
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().email, email);
});

test("five failed sign-ins lock the account", { skip: !enabled }, async () => {
  const email = `locked-${suffix}@example.invalid`;
  const { secret } = await enrol(email, "SUPPORT", "noch-ein-langes-passwort");
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await post("/v1/auth/admin/login", { email, password: "falsch-falsch-falsch", code: "000000" })).statusCode, 401);
  }
  const right = await post("/v1/auth/admin/login", {
    email, password: "noch-ein-langes-passwort", code: codeAt(secret, stepAt(Date.now())),
  });
  assert.equal(right.statusCode, 403, "locked, even with the right credentials");
});

test("roles: each staff member reaches only their own work; owners reach everything", { skip: !enabled }, async () => {
  const support = await createAdmin(app, "SUPPORT");
  const ops = await createAdmin(app, "OPS");
  const owner = await createAdmin(app, "OWNER");

  assert.equal((await get("/v1/admin/support/cases", support.token)).statusCode, 200);
  assert.equal((await get("/v1/admin/applications/merchants", support.token)).statusCode, 403);
  assert.equal((await get("/v1/admin/applications/merchants", ops.token)).statusCode, 200);
  assert.equal((await get("/v1/admin/support/cases", ops.token)).statusCode, 403);
  assert.equal((await get("/v1/admin/staff", ops.token)).statusCode, 403);
  for (const url of ["/v1/admin/staff", "/v1/admin/support/cases", "/v1/admin/applications/merchants", "/v1/admin/audit"]) {
    assert.equal((await get(url, owner.token)).statusCode, 200, url);
  }

  // A token for an account that does not exist is worthless.
  const forged = app.jwt.sign({ sub: "nobody", actor: "ADMIN" });
  assert.equal((await get("/v1/admin/support/cases", forged)).statusCode, 401);
});

test("disabling a staff member ends their access at once, and the last owner stays", { skip: !enabled }, async () => {
  const owner = await createAdmin(app, "OWNER");
  const support = await createAdmin(app, "SUPPORT");
  assert.equal((await get("/v1/admin/support/cases", support.token)).statusCode, 200);

  const disabled = await app.inject({
    method: "PATCH", url: `/v1/admin/staff/${support.id}`,
    headers: { authorization: `Bearer ${owner.token}` }, payload: { disabled: true },
  });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal((await get("/v1/admin/support/cases", support.token)).statusCode, 401, "the same token, refused immediately");

  const self = await app.inject({
    method: "PATCH", url: `/v1/admin/staff/${owner.id}`,
    headers: { authorization: `Bearer ${owner.token}` }, payload: { disabled: true },
  });
  assert.equal(self.statusCode, 400);

  // With every other owner disabled, the last one cannot be demoted.
  await prisma.adminUser.updateMany({ where: { role: "OWNER", id: { not: owner.id } }, data: { disabledAt: new Date() } });
  const other = await createAdmin(app, "OWNER");
  await prisma.adminUser.update({ where: { id: owner.id }, data: { disabledAt: new Date() } });
  const lastOwner = await app.inject({
    method: "PATCH", url: `/v1/admin/staff/${other.id}`,
    headers: { authorization: `Bearer ${other.token}` }, payload: { role: "OPS" },
  });
  assert.equal(lastOwner.statusCode, 400);
});

test("every staff request is in the audit log; shops go live only after the checklist", { skip: !enabled }, async () => {
  const ops = await createAdmin(app, "OPS");
  const owner = await createAdmin(app, "OWNER");
  const city = await prisma.city.create({ data: { country: "DE", name: "Leipzig", slug: `lz-${suffix}`, isLive: true } });
  const shop = await prisma.merchant.create({
    data: {
      slug: `pending-${suffix}`, name: "Neu", type: "CAFE", status: "PENDING_VERIFICATION", cityId: city.id,
      street: "A", houseNumber: "1", postalCode: "04109", addressCity: "Leipzig", latitude: 51.34, longitude: 12.37,
      legalName: "Neu GmbH", legalAddress: "Leipzig", registrationNo: "HRB 9", vatId: "DE111111111",
      contactEmail: `neu-${suffix}@example.invalid`, contactPhone: "+49341",
    },
  });

  const incomplete = await post(`/v1/admin/merchants/${shop.id}/verify`, { identityDocumentChecked: true }, ops.token);
  assert.equal(incomplete.statusCode, 400);
  const verified = await post(`/v1/admin/merchants/${shop.id}/verify`, {
    identityDocumentChecked: true, tradeRegisterChecked: true, payoutAccountChecked: true,
  }, ops.token);
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal((await prisma.merchant.findUniqueOrThrow({ where: { id: shop.id } })).status, "ACTIVE");

  // The hook writes after the response; give it a moment.
  await new Promise((r) => setTimeout(r, 100));
  const audit = await get(`/v1/admin/audit?actorId=${ops.id}`, owner.token);
  const entries = audit.json() as { action: string; entityId: string; metadata: { statusCode: number } }[];
  const verify = entries.filter((e) => e.action === "POST /v1/admin/merchants/:id/verify");
  assert.equal(verify.length, 2, "the refused attempt is logged as well as the successful one");
  assert.ok(verify.every((e) => e.entityId === shop.id));
  assert.deepEqual(verify.map((e) => e.metadata.statusCode).sort(), [200, 400]);
});
