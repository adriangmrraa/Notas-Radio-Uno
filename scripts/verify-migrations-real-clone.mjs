/**
 * verify-migrations-real-clone.mjs — corre el migrator REAL de drizzle-orm
 * (node-postgres) contra una base PostgreSQL local, replicando el code path de
 * runMigrations() en src/server/db/migrate.ts (mismo dialect.migrate de
 * pg-core: guard por folderMillis del journal vs created_at maximo).
 *
 * Uso (cluster efimero local, ver BRIEF-T_A73E432C):
 *   node scripts/verify-migrations-real-clone.mjs <dbname> [port] [user]
 *
 * No usa DATABASE_URL ni secretos: solo credenciales locales trust.
 * Imprime EXIT 0 si migrate() no lanzo error (no implica "aplico todo":
 * el guard de folderMillis puede saltear migraciones — verificar
 * drizzle.__drizzle_migrations y los objetos esperados despues).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const dbname = process.argv[2] || 'prod_clone2';
const port = Number(process.argv[3] || 5442);
const user = process.argv[4] || 'postgres';

const client = new pg.Client({
  host: '127.0.0.1',
  port,
  user,
  database: dbname,
});
await client.connect();
const db = drizzle(client);
console.log(`[migrator] connected to ${dbname}@127.0.0.1:${port}`);
const t0 = Date.now();
try {
  await migrate(db, { migrationsFolder: './drizzle' });
  console.log(`[migrator] migrate() OK in ${Date.now() - t0}ms`);
} catch (err) {
  console.log(`[migrator] migrate() FAILED in ${Date.now() - t0}ms`);
  console.error(err);
  process.exitCode = 1;
}
await client.end();
