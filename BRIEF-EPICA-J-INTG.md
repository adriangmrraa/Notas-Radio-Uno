# BRIEF-EPICA-J-INTG.md - PeriodistApp: preparar integracion de Epica J sobre origin/master

Worktree: C:/Users/Asus/orca/workspaces/periodistapp/epica-j-integ-20261129
Rama: epica-j-integ-20261129
Base: origin/master = 39d1bfbb714326ad0457f14d8bd45a186591872b (master NO mergeado con Epica J)
Rama a integrar: origin/backup/epica-j-deployability-review-20261129 = 4486f1c (review con gates verdes)
Kanban de registro: t_7917bbdd (no la reclames ni la modifiques)

OBJETIVO: dejar el arbol RESULTANTE de integrar Epica J sobre origin/master con gates frescos
en contexto nuevo. NO push a master ni deploy: lo hace el orquestador en el proximo tick si
los gates quedan verdes.

PASOS
1. git fetch origin --quiet
2. git merge --ff-only origin/backup/epica-j-deployability-review-20261129
   fallback: git merge --ff-only 4486f1c
   Debe ser FF (origin/master es ancestro). Si NO es FF o hay conflicto, PARA y reporta
   INCOMPLETE sin resolver semantica.
3. npm ci (NO npm install) para resincronizar el lockfile. Si npm ci falla, reporta el error
   exacto, no regeneres el lock.
4. GATES con EXIT CODE REAL, en este worktree:
   npx tsc --noEmit -> EXIT 0
   npm run build -> EXIT 0 (vite + tsc -p tsconfig.server.json)
   npx vitest run -> EXIT 0 con conteo (el reviewer reporto 59 archivos / 1081 tests; confirma)
   git diff --check -> limpio
   node scripts/smoke-boot.mjs -> EXIT 0
   node scripts/verify-migration-pglite.mjs -> EXIT 0 (23 migraciones + idempotencia)
   git status --porcelain --untracked-files=all -> vacio al final
   Un gate sin exit code NO es verde. Captura cada salida en un log.
5. Migraciones: si el diff introduce migraciones drizzle nuevas, NO las apliques contra ninguna
   base: reportalas como bloqueante para produccion.
6. Reporte en docs/REVIEW-EPICA-J-INTG.md: SHA integrado, los 17 commits de la linea, archivos
   cambiados, salida y exit code de cada gate, migraciones, riesgos, veredicto READY-FOR-INTEGRATION
   o INCOMPLETE con motivo.
7. Commit con paths explicitos (nunca git add -A ni git add .), mensaje conventional en espanol
   rioplatense sin atribucion de IA. Push de backup de ESTA rama:
   git push origin HEAD:refs/heads/integ/epica-j-20261129

REGLAS DURAS: solo este worktree; nunca tocar el checkout compartido
C:/Users/Asus/Documents/estabilizacion/periodistapp; NO push a master; NO deploy; NO aplicar
migraciones; sin secrets en logs ni commits; si un gate falla reportalo tal cual, no lo maquilles.
