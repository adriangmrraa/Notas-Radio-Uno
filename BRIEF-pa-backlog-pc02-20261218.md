KANBAN_TASK_ID: t_736a5fb9

# PeriodistApp — reconciliar la pila pc-02 + ramas hermanas contra origin/master

## OBJETIVO
Dejar la línea pc-02 de PeriodistApp reconciliada y verificada contra `origin/master` (base correcta), en
un worktree Orca AISLADO, con gates reales y exit codes. Esta unidad NO integra a master, NO deploya y
NO aplica migraciones: entrega la rama reconciliada + evidencia para que el orquestador decida.

## ESTADO ACTUAL (medido 2026-12-18, no asumir — re-medir antes de actuar)
- Checkout compartido: `C:/Users/Asus/Documents/estabilizacion/periodistapp` → SOLO LECTURA.
- ESTE worktree (aislado): `C:/Users/Asus/orca/workspaces/periodistapp/pa-backlog-pc02-20261218`
  rama `pa-backlog-pc02-20261218`, HEAD `cf2fac4` (= `origin/master`), `package-lock.json` MODIFICADO
  (residuo preexistente: NO commitearlo, NO revertirlo, NO tocarlo salvo bug real demostrado).
- Base correcta: `origin/master` = `cf2fac4`. `origin` = `adriangmrraa/Notas-Radio-Uno.git`.
  El remoto `periodistapp` = `adriangmrraa/PeriodistApp-6.0.git` (master `78c3536`, ancestro de
  `origin/master`): NO publicar ahí. Todos los refs de este trabajo viven en `origin`.
- Contenedores de la pila pc-02 (medido con `git rev-list --count origin/master..origin/<rama>`):
  | rama | sha | ahead | detrás de master |
  |---|---|---|---|
  | `backup/pc02-integ-gates-20261201` | c2b9668 | 8 | 37 |
  | `pc02-integ-20261201` | a9cbd2e | 7 | 38 |
  | `integ/pc02-integ-20261130` | 1e8c0ae | 3 | 68 |
  | `integ/pc02-w1w2-20261130` | 952b837 | 2 | 121 |
  | `pc-02-w1w2-fix` | 8948126 | 1 | 278 |
  | `pc-02-conductors-persons` | 30e34d7 | 1 | 279 |
  | `integ/gurnard-integ-20261130` | b36651f | 1 | 121 |
  | `chore/remotion-lockfile` | 3ebd468 | 1 | 206 |
- TOPOLOGÍA (medida, no asumir): la CÚSPIDE de la pila pc-02 es `backup/pc02-integ-gates-20261201`
  (c2b9668, 8 commits): contiene a `pc02-integ-20261201`, `integ/pc02-integ-20261130`,
  `integ/pc02-w1w2-20261130` y `pc-02-w1w2-fix`. `pc-02-conductors-persons`, `integ/gurnard-integ-20261130`
  y `chore/remotion-lockfile` son ramas hermanas independientes de 1 commit (NO son ancestros de la cúspide).
- `backup/pc02-integ-gates-20261201` vs master: 6 archivos cambiados, SIN migraciones drizzle.
- NO tocar `claude/automate-transcription-publishing-GiWew`: tiene cero merge-base con `origin/master`
  (otra app legacy) y ya está documentada como no-op en `docs/qa/CLAUDE-AUTOMATE-RECONCILE-RESULT.md`.
- Remoto `vps` (vps:/opt/periodistapp/repo.git) NO responde como repo git → NO hay deploy de PeriodistApp.

## PASOS CONCRETOS
1. `git fetch origin --quiet` y re-medir la tabla de arriba (`rev-list --count origin/master..origin/<rama>`).
   Si cambió, actualizar este brief antes de actuar.
2. Crear ramas locales de trabajo desde `origin/master` (nunca desde el checkout compartido):
   `git branch review/pc02-cusp-20261218 origin/master` y equivalentes para cada rama hermana.
3. Traer la cúspide a un worktree de revisión y hacer `git merge --no-ff` sobre `origin/master`:
   - `backup/pc02-integ-gates-20261201` (cúspide, 8 commits) — este es el merge principal.
   - Después, en el MISMO árbol de revisión, los 1-commit hermanos: `pc-02-conductors-persons`,
     `integ/gurnard-integ-20261130`, `chore/remotion-lockfile`. Si alguno entra en conflicto con la
     cúspide, resolver con KEEP-BOTH preservando ambas versiones y documentarlo; si el conflicto es
     SEMÁNTICO (misma feature con dos comportamientos), NO resolver a ojo: documentar el bloqueo.
4. Auditar el diff resultante: archivos tocados, migraciones drizzle (NO aplicar NINGUNA),
   cambios de dependencias, scripts de seed, migraciones de renumeración.
5. Correr GATES REALES sobre el árbol resultante y anotar EXIT CODE + resumen de cada uno:
   - `NODE_OPTIONS=--max-old-space-size=2048 npx tsc --noEmit` → EXIT esperado 0
   - `npm run build` → EXIT 0 (Vite + `tsc -p tsconfig.server.json`; `drizzle-kit generate` debe decir
     "No schema changes" si no hay migraciones nuevas)
   - tests de la línea tocada (suite jsdom storage + pglite): `npx vitest run` con conteo impreso
     (archivos y tests) → EXIT 0. No contar `skipped` como aprobado.
   - `git diff --check` → limpio
   - `git status --porcelain --untracked-files=all` → sólo lo esperado (el `package-lock.json` residual
     queda documentado, sin tocar).
6. Commitear por unidades lógicas en la rama de revisión con PATHS EXPLÍCITOS (nunca `git add -A`,
   nunca `git add .`), mensajes convencionales en español, SIN atribución de IA. Un commit por unidad
   lógica, no uno gigante.
7. Push de BACKUP (nunca a master): `git push origin HEAD:refs/heads/backup/pa-pc02-recon-20261218`
   y verificar por lectura con `git ls-remote origin refs/heads/backup/pa-pc02-recon-20261218`.
   Verificar `git rev-list --count HEAD --not --remotes` = 0 (nada queda sólo en disco).
8. Escribir el reporte en `docs/qa/PA-PC02-RECON-20261218.md` (commiteado, paths explícitos) con:
   SHA base, SHA de la cúspide, SHA final de la rama, lista de archivos, migraciones detectadas (si
   hubo), EXIT CODE real de cada gate, conflictos y su resolución, y veredicto
   `READY-FOR-INTEGRATION` o `INCOMPLETE: <motivo>`.

## LÍMITES DUROS
- NUNCA tocar el checkout compartido `C:/Users/Asus/Documents/estabilizacion/periodistapp` para escribir.
- NUNCA `git add -A`, `git add .`, `git stash`, `git checkout` en el checkout compartido.
- NUNCA push a `master`, NUNCA merge a master, NUNCA deploy, NUNCA aplicar migraciones.
- NO tocar `package-lock.json` (residuo) salvo bug real demostrado; si hay que tocarlo, commit aparte.
- NO exponer credenciales ni connection strings; NO leer valores de secretos.
- Si el diff trae migraciones drizzle nuevas o renumeradas: NO aplicarlas, reportar como bloqueante.
- Si un gate falla: NO "arreglar" a ciegas. Dejar el log, documentar el fallo exacto y el estado.
- Si el trabajo ya está hecho (o la rama ya quedó contenida en master): no rehacerlo; documentar el
  no-op con la medición que lo demuestra.

## CRITERIO DE ACEPTACIÓN (observable)
1. Rama `backup/pa-pc02-recon-20261218` publicada en `origin` con SHA verificado por `ls-remote`.
2. `git rev-list --count HEAD --not --remotes` = 0 en el worktree.
3. Los 5 gates con EXIT CODE real y salida citable en `docs/qa/PA-PC02-RECON-20261218.md`
   (tsc, build, vitest con conteo, diff --check, status).
4. Migraciones: lista explícita (vacía o con nombres). Cero migraciones aplicadas.
5. Veredicto una línea: `READY-FOR-INTEGRATION` o `INCOMPLETE: <motivo>`.

## FORMATO DE REPORTE FINAL (en la respuesta del agente, conciso)
- HICE: <qué se reconcilió> — rama + SHA — gates: tsc EXIT?, build EXIT?, vitest <n>/<n> EXIT?,
  diff-check EXIT?
- QUEDA: migraciones detectadas (nombres), conflictos semánticos (si hubo), estado de master (sin tocar).
- SIGUIENTE: una sola acción para el orquestador (integrar / resolver X / aplicar migraciones con firma).


## ADDENDUM DEL ORQUESTADOR — 2026-12-18 06:35 ART (medido; NO re-medir a ciegas, verificar y seguir)

Medicion de CONTENIDO (no de SHA) contra `origin/master` = `cf2fac4`, hecha con
`git log --cherry-pick --right-only --no-merges origin/master...origin/<rama>` + comparacion
de blobs (`git rev-parse <ref>:<path>`) archivo por archivo. Resultado:

1. `backup/pc02-integ-gates-20261201` (cuspide pc-02, 8c): su contenido UNICO vs master son
   SOLO 6 archivos, todos docs/logs: `BRIEF-PC02-INTEG.md`, `RESULT-PC02-INTEG.md`,
   `build-gate.log`, `vitest-gate.log`, `vitest-gate-single.log`, `vitest-rerun.log`
   (+2427 lineas, 0 archivos de codigo, 0 migraciones). El codigo funcional de la pila
   YA esta en master.
2. `pc-02-conductors-persons` (1c): los blobs de codigo son IDENTICOS a master
   (`drizzle/0007_rare_thena.sql` = 7f5fa1d7bb, `drizzle/meta/0007_snapshot.json` = 84749fed8d,
   `src/server/db/schema/persons.ts` = f0d113ed7a). Solo difieren 2 archivos, y en AMBOS la
   version de la rama es MAS VIEJA que la de master:
   - `drizzle/meta/_journal.json`: master tiene las entradas 0008..0031+; la rama corta en 0007.
     TOMAR la version de la rama REGRESIONA/duplica el journal de drizzle. Conservar la de master.
   - `scripts/verify-migration-pglite.mjs`: master cubre Epica B + C + PC-07 + PC-09 + PD-01;
     la rama tiene la version corta. Conservar la de master.
3. `chore/remotion-lockfile`, `ph-01-design-system`, `ph-02-public-landing`: unico archivo
   `remotion/package-lock.json`, y el blob de MASTER (15dfa47eeb, commit 0d897f5 del 2026-12-02)
   es POSTERIOR al de la rama (7f3f70f7e8, commit 3ebd468 del 2026-11-10). Conservar el de master.
4. `pc-02-w1w2-fix`, `integ/pc02-integ-20261130`, `integ/pc02-w1w2-20261130`, `ph-03..ph-07`,
   `pc-02-integrate`, `fix/gurnard-gates-20261130`, `integ/gurnard-reconcile-20261130`,
   `backup/gurnard-d6fe021`, `integ/gurnard-rebase-20261216`: 0 parches unicos / ahead=0 =>
   YA CONTENIDAS en master. No-op, documentado.
5. `claude/automate-transcription-publishing-GiWew` (14c): CERO merge-base con master y
   `package.json` name = "nueva-carpeta" (distinto de "periodistapp"): es otra app legacy.
   NUNCA mergear (un merge reemplazaria la app entera). Coincide con la tarjeta cerrada
   t_54bc468b. Queda fuera de alcance.
6. `backup/pa-claude-automate-reconcile-20261216`, `periodistapp/t_bcc91369-...`,
   `periodistapp/t_cec057cf-...`, `integ/gurnard-integ-20261130`: su unico contenido faltante
   son docs de reconciliacion (2-3 archivos .md/.log c/u).

CONSECUENCIA OPERATIVA (leer antes de mergear):
- Se espera que el merge de la cuspide aporte SOLO docs/logs. Si el merge --no-ff introduce
  cambios de codigo o de migraciones, es señal de que algo NO es lo medido: PARÁ y reportá.
- NUNCA introduzcas entradas duplicadas en `drizzle/meta/_journal.json` ni versions viejas de
  `scripts/verify-migration-pglite.mjs` o de `remotion/package-lock.json`. Tras tu merge,
  estos 3 archivos deben quedar byte-identicos a `origin/master`; si no quedan, restauralos
  explicitamente con `git checkout origin/master -- <path>` y declaralo en el informe.
- Si al final el delta es 100% docs/logs, eso es el resultado CORRECTO y suficiente: no inventes
  commits de codigo para que el diff "se vea grande". Un no-op bien medido vale mas que un
  merge que regresiona el journal de drizzle.
- El informe debe incluir una TABLA no-op por rama (rama | parches unicos | contenido ausente
  | veredicto: ya-integrada / docs-pendientes / fuera-de-alcance).

GATES: los mismos del brief (tsc, build, vitest con conteo, diff --check, status). Si un gate
falla por deuda preexistente, demostralo con `git diff --quiet origin/main -- <archivo>` (o
`git log -1 --format=%h <archivo>`) y NO lo "arregles" a mano si es ajeno al scope de este brief.
