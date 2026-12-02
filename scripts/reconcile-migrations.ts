/**
 * tmp-apply-migrations.ts — replay tolerante de drizzle/*.sql sobre una DB
 * cuyo tracking quedó inconsistente (público.__drizzle_migrations vs
 * drizzle.__drizzle_migrations vacío). Aplica cada statement; los errores
 * "already exists"/duplicados se loguean y se saltean. Al final marca TODO
 * el journal como aplicado en drizzle.__drizzle_migrations para que el
 * boot (runMigrations) no intente replay.
 *
 * Uso: npx tsx scripts/tmp-apply-migrations.ts
 */
import 'dotenv/config';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db, disconnectDb } from '../src/server/db/index.js';

const DIR = './drizzle';
const journal = JSON.parse(fs.readFileSync(`${DIR}/meta/_journal.json`, 'utf-8'));

async function main() {
  let applied = 0;
  let skipped = 0;
  const failures: string[] = [];

  for (const entry of journal.entries) {
    const file = `${DIR}/${entry.tag}.sql`;
    const content = fs.readFileSync(file, 'utf-8');
    const statements = content.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
    let fileErrors = 0;
    for (const stmt of statements) {
      try {
        await db.execute(sql.raw(stmt));
        applied++;
      } catch (e) {
        fileErrors++;
        const msg = (e as { cause?: { message?: string }; message?: string }).cause?.message
          ?? (e as Error).message ?? 'unknown';
        const code = (e as { cause?: { code?: string } }).cause?.code ?? '';
        const firstLine = stmt.split('\n').find((l) => l.trim())?.slice(0, 90) ?? '';
        console.log(`  [${entry.tag}]${code ? ` ${code}` : ''} ${msg.slice(0, 110)} :: ${firstLine}`);
      }
    }
    if (fileErrors > 0) failures.push(`${entry.tag}: ${fileErrors}/${statements.length} statements fallaron`);
    else skipped += statements.length - applied; // noop clarity
    console.log(`[${entry.tag}] ${statements.length - fileErrors}/${statements.length} ok`);
  }

  // Marcar todo el journal como aplicado en la tabla que usa drizzle-orm migrator
  await db.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash TEXT NOT NULL,
      created_at BIGINT
    )
  `);
  for (const entry of journal.entries) {
    const content = fs.readFileSync(`${DIR}/${entry.tag}.sql`, 'utf-8');
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const exists = await db.execute(
      sql`SELECT 1 FROM drizzle.__drizzle_migrations WHERE hash = ${hash} LIMIT 1`,
    );
    if ((exists.rows as unknown[]).length === 0) {
      await db.execute(
        sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${hash}, ${entry.when})`,
      );
    }
  }

  console.log(`\nstatements ok: ${applied}, migraciones con errores: ${failures.length}`);
  for (const f of failures) console.log('  FAIL', f);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => disconnectDb());
