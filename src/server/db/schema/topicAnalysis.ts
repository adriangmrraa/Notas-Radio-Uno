import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { tenants } from './tenants.js';
import { transmissions } from './transmissions.js';

/**
 * topic_pending_confirmations — estado de la confirmación en 2 fases del
 * análisis de temas (topicAnalysisService).
 *
 * Un tema "completed" + newsworthy con confidence media/baja queda acá una
 * ronda: en el análisis siguiente, si vuelve como completed se confirma y
 * se publica; si vuelve "ongoing" fue un falso positivo (tangente) y se
 * descarta. El estado vive en DB — nunca en memoria del proceso — así un
 * restart del server no pierde la ronda de confirmación.
 *
 * Scope: `transmission_id` NULL = análisis a nivel tenant (p.ej. VOD/manual
 * sin transmisión asociada); con valor, el estado es por transmisión.
 * `topic` guarda el nombre normalizado que devolvió el modelo en la ronda
 * de primera detección — la comparación usa `topicsSimilar` (tolerante),
 * no igualdad exacta.
 */
export const topicPendingConfirmations = pgTable(
  'topic_pending_confirmations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    transmissionId: uuid('transmission_id').references(() => transmissions.id, {
      onDelete: 'cascade',
    }),
    topic: varchar('topic', { length: 500 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('topic_pending_confirmations_tenant_idx').on(t.tenantId),
    index('topic_pending_confirmations_scope_idx').on(t.tenantId, t.transmissionId),
  ],
);
