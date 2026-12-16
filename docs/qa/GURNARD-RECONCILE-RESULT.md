# GURNARD-RECONCILE-RESULT — merge `backup/gurnard-d6fe021` → `origin/master`

Fecha: 2026-12-16 · Worktree: `C:/Users/Asus/orca/workspaces/periodistapp/pa-gurnard-rebase-20261216`
Rama: `pa-gurnard-rebase-20261216` → push backup a `origin/integ/gurnard-rebase-20261216`

## SHAs

| Commit | Descripción |
|---|---|
| `d50e5eb` | merge: reconciliar backup/gurnard-d6fe021 contra origin/master |
| `722530b` | docs(qa): notas de reconciliacion gurnard->master y brief del merge |

Padres del merge: `8d7d58d` (origin/master) + `d6fe021` (origin/backup/gurnard-d6fe021).

## Gates (exit codes reales)

| Gate | Comando | Exit |
|---|---|---|
| Typecheck | `npx tsc --noEmit` | **0** |
| Build | `npm run build` | **0** ("No schema changes, nothing to migrate") |
| Tests | `npx vitest run tests/assets.test.ts tests/editorial-resolution.test.ts tests/aiUsage.test.ts tests/face-enrollment.test.ts` | **0** — 4 archivos, 118 tests passed |
| Whitespace | `git diff --check` / `git diff --cached --check` | **0** |

Nota tests: la reconciliación **no tocó ningún archivo de `tests/`**
(gurnard no agregó tests; los de master quedaron intactos). Se corrió un
subset representativo de las áreas reconciliadas (assets ledger,
editorial resolution, aiUsage, face-enrollment): 118/118 verdes. Suite
completa: **NOT RUN** (fuera del alcance pedido; el brief pide vitest
sobre los tests tocados — ninguno fue tocado).

## Conflictos y decisión

34 archivos en conflicto. Resumen completo en `GURNARD-RECONCILE-NOTES.md`.

- **Todos los conflictos de `src/server/**` → lado master (ours)**: master
  ya contiene la reconciliación gurnard→master evolucionada (migraciones
  `0026`–`0030`, schema completo, servicios PA/PE/PF/PI).
- **`remotion/src/Root.tsx` → unión**: imports de master + `LiveClipOverlay`.
- **`routes/generate.ts`, `services/pipelineService.ts` → borrados**
  (master los eliminó).
- **Merge limpio contaminado revertido a master**:
  `usageTracker.ts` (importaba quotaService/aiCostMeter dropeados),
  `emailService.ts` (exports duplicados), `notificationService.ts`
  (agregados sin consumidores).
- **24 archivos gurnard-only dropeados** por duplicar schema/servicios de
  master (lista exacta en NOTES).
- **Conservados**: docs (`AUDIT-BRIEF.md`, `PERIODISTAPP-KANBAN.md`,
  `BRIEF-pa-gurnard-rebase.md`, `sdd/live-creator-platform/**`),
  `Dockerfile.face` + `face/` (Python InsightFace), `lib/cosine.ts`,
  `LiveClipOverlay.tsx` + registro en `Root.tsx`, font-fallbacks en
  `NewsClip`/`QuoteClip`, excepción `.gitignore` para `face/**/*.py`.

## Migraciones

- Gurnard `0005`–`0009` → superadas por master `0026`–`0030` (contenido
  reconciliado; `0030` byte-idéntica a `0009`).
- Gurnard `0010_transmissions_pipeline_config` → no-op
  (`transmissions.pipeline_config` ya existe en master).
- Gurnard `0011_plans_seed` → superada por `scripts/seed-plans.ts` +
  `planService` + `tests/planSeeds.test.ts`.
- `drizzle/meta/_journal.json` y snapshots `0005`–`0010` (lado gurnard)
  → descartados; snapshots en conflicto → master.
- **No se aplicó ninguna migración a ninguna base.**
- Issue heredado (preexistente, no del merge): journal de master con
  `when` < `created_at` de prod para 0025–0030 → migrator los skipea;
  ver `docs/results/RESULT-T_A73E432C.md`.

## Estado final

`git status --porcelain`: limpio (todo commiteado; sólo quedó
`BRIEF-pa-gurnard-rebase.md` que luego se commiteó en `722530b`).

```
$ git rev-list --count HEAD --not --remotes   # post-push
$ git ls-remote --heads origin integ/gurnard-rebase-20261216
```
(ver valores finales en el reporte de sesión)

## NOT VERIFIED

- Suite completa de vitest (se corrió subset; ver arriba).
- `npm run build` completo de remotion/ (el build del repo pasó; no se
  renderizó ningún video).
- Comportamiento runtime del merge (no se levantó el server ni se tocó
  ninguna base).
