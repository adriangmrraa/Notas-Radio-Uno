/**
 * pilot-account.ts — Cuenta de prueba "cliente pago" para el piloto PI-07.
 *
 * Uso:
 *   PILOT_EMAIL='vos@ejemplo.com' PILOT_PASSWORD='clave-segura' \
 *     PILOT_PLAN='enterprise' npx tsx scripts/pilot-account.ts
 *
 * Crea (o reutiliza) usuario + tenant + membresía owner + suscripción con
 * status 'active' y plan tope — SIN pagos reales: es el estado final de un
 * cliente que pagó. Idempotente: re-run no duplica ni pisa la password de
 * una cuenta existente.
 *
 * Requiere DATABASE_URL y los planes sembrados (`npm run db:push` +
 * `npx tsx scripts/seed-plans.ts` si es la primera vez).
 */

import 'dotenv/config';
import bcrypt from 'bcryptjs';
import slugify from 'slugify';
import { eq, and } from 'drizzle-orm';

import { db, disconnectDb } from '../src/server/db/index.js';
import {
  users,
  tenants,
  userTenants,
  plans,
  subscriptions,
} from '../src/server/db/schema/index.js';
import { syncTenantFeaturesForTenant } from '../src/server/services/tenantFeaturesService.js';

const BCRYPT_ROUNDS = 12;

async function main(): Promise<void> {
  const email = process.env.PILOT_EMAIL;
  const password = process.env.PILOT_PASSWORD;
  const planName = process.env.PILOT_PLAN ?? 'enterprise';
  const orgName = process.env.PILOT_ORG ?? 'Piloto Radio Uno';

  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL no configurada.');
    process.exit(1);
  }
  if (!email || !password) {
    console.error('Definí PILOT_EMAIL y PILOT_PASSWORD.');
    process.exit(1);
  }
  if (password.length < 10) {
    console.error('PILOT_PASSWORD debe tener al menos 10 caracteres.');
    process.exit(1);
  }

  const [plan] = await db.select().from(plans).where(eq(plans.name, planName)).limit(1);
  if (!plan) {
    console.error(`Plan '${planName}' no existe — corré seed-plans primero.`);
    process.exit(1);
  }

  // 1) Usuario (reusar si existe — no tocar su password)
  let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user) {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    [user] = await db
      .insert(users)
      .values({
        email,
        passwordHash,
        fullName: 'Piloto Test',
        role: 'owner',
        status: 'active',
        isVerified: true,
      })
      .returning();
    console.log(`[pilot] usuario creado: ${email}`);
  } else {
    // Asegurar acceso: status activo + verificado (cuenta de prueba interna)
    if (user.status !== 'active' || !user.isVerified) {
      await db
        .update(users)
        .set({ status: 'active', isVerified: true })
        .where(eq(users.id, user.id));
      console.log(`[pilot] usuario ${email} reactivado/verificado`);
    } else {
      console.log(`[pilot] usuario existente reutilizado: ${email}`);
    }
  }

  // 2) Tenant (reusar por slug o el primero del usuario)
  let tenantId = user.tenantId ?? null;
  if (!tenantId) {
    const [membership] = await db
      .select({ tenantId: userTenants.tenantId })
      .from(userTenants)
      .where(and(eq(userTenants.userId, user.id), eq(userTenants.role, 'owner')))
      .limit(1);
    tenantId = membership?.tenantId ?? null;
  }

  let tenant;
  if (tenantId) {
    [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  }
  if (!tenant) {
    let slug = slugify(orgName, { lower: true, strict: true });
    const [clash] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, slug)).limit(1);
    if (clash) slug = `${slug}-${Date.now().toString(36)}`;
    [tenant] = await db
      .insert(tenants)
      .values({
        name: orgName,
        slug,
        ownerId: user.id,
        platformName: orgName,
        isActive: true,
        onboardingCompleted: true,
      })
      .returning();
    console.log(`[pilot] tenant creado: ${tenant.name} (${tenant.slug})`);
  } else {
    console.log(`[pilot] tenant existente reutilizado: ${tenant.name}`);
  }

  // 3) Membresía owner
  const [membership] = await db
    .select()
    .from(userTenants)
    .where(and(eq(userTenants.userId, user.id), eq(userTenants.tenantId, tenant.id)))
    .limit(1);
  if (!membership) {
    await db.insert(userTenants).values({
      userId: user.id,
      tenantId: tenant.id,
      role: 'owner',
      status: 'active',
    });
    console.log('[pilot] membresía owner creada');
  }
  if (user.tenantId !== tenant.id) {
    await db.update(users).set({ tenantId: tenant.id }).where(eq(users.id, user.id));
  }

  // 4) Suscripción 'active' con el plan tope (equivale a "pagó y sigue activo")
  const [existingSub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenant.id))
    .limit(1);
  const now = new Date();
  const periodEnd = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000); // 1 año de piloto
  if (existingSub) {
    await db
      .update(subscriptions)
      .set({
        planId: plan.id,
        status: 'active',
        trialEndsAt: null,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        cancelAtPeriodEnd: false,
        suspendedAt: null,
      })
      .where(eq(subscriptions.id, existingSub.id));
    console.log(`[pilot] suscripción actualizada → plan '${planName}' active`);
  } else {
    await db.insert(subscriptions).values({
      tenantId: tenant.id,
      planId: plan.id,
      status: 'active',
      currentPeriodStart: now,
      currentPeriodEnd: periodEnd,
      billingPeriod: 'monthly',
    });
    console.log(`[pilot] suscripción creada → plan '${planName}' active`);
  }

  // 5) Feature flags del plan (sin pisar overrides)
  await syncTenantFeaturesForTenant(tenant.id);
  console.log('[pilot] features sincronizadas desde el plan');

  console.log('\n=== LISTO ===');
  console.log(`Email:    ${email}`);
  console.log(`Password: la que pasaste en PILOT_PASSWORD`);
  console.log(`Plan:     ${plan.displayName} (${plan.name}) — status active`);
  console.log(`Tenant:   ${tenant.slug}`);
}

main()
  .catch((err) => {
    console.error('[pilot] Error:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDb();
  });
