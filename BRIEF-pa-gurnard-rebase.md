# BRIEF — PeriodistApp: rebasar/reconciliar la línea `backup/gurnard-d6fe021` contra `origin/master`

## Contexto medido (2026-12-16, no asumido)

- Repo: `C:/Users/Asus/Documents/estabilizacion/periodistapp`
- Default branch: `master` (NO existe `main`).
- `origin/master` = `8d7d58dbfab260fb56e4d9606f8810679e1a5cdf`
- Rama a integrar: `origin/backup/gurnard-d6fe021` @ `d6fe021` — **7 commits adelante, 285 atrás** de `origin/master`.
- Commits de la línea (de más nuevo a más viejo):
  - `d6fe021 docs: preserve audit brief and kanban snapshot`
  - `d3963a1 docs(sdd): handoff live-creator-platform para retomar en terminal limpia`
  - `8b62083 feat(saas): T2 hardening — auth multi-tenant, invites, billing machine, dunning, admin console (WU4)`
- Worktree asignado (aislado, ya creado desde `origin/master`): `C:/Users/Asus/orca/workspaces/periodistapp/pa-gurnard-rebase-20261216`
- Rama de trabajo: `pa-gurnard-rebase-20261216` (base `8d7d58d`)

## Objetivo único

Dejar la línea `gurnard` **reconciliada y verificable contra `origin/master` actual**, sin mergear a `master` y sin pushear a `master`.

El objetivo NO es "terminar gurnard": es **reconciliar** lo que ya existe y entregar un árbol donde:
1. el código de la línea `gurnard` esté aplicado sobre `origin/master` actual;
2. los conflictos resueltos con criterio explícito y documentado;
3. los gates reales del repo pasen con exit code 0 sobre el árbol resultante;
4. la rama quede commiteada y **pusheada como backup** en `origin`, lista para que el orquestador la integre.

## Procedimiento

1. **Nunca** toques el checkout compartido `C:/Users/Asus/Documents/estabilizacion/periodistapp` para escribir. Sólo este worktree.
2. `git fetch origin` y confirmá que `origin/master` sigue en `8d7d58d` (si avanzó, re-evaluá el plan).
3. Integrá la línea con **merge --no-ff** de `origin/backup/gurnard-d6fe021` sobre `origin/master` en ESTE worktree. Preferí merge (no rebase): preserva la historia de la línea y deja el conflicto visible y auditable.
4. **Resolución de conflictos con criterio, no adivinanza.** Para cada conflicto:
   - Leé el lado de `master` (`:2:<file>`) y el lado de `gurnard` (`:3:<file>`).
   - Regla: el lado de `master` manda en todo lo que ya esté implementado y testeado allí; `gurnard` aporta únicamente lo que master **no** tiene (módulos, campos, rutas, tests propios).
   - Si un archivo implementa **lo mismo** en los dos lados, ganá `master` y **portá a mano** los componentes de gurnard que falten en master. Perder una capacidad o un test está prohibido.
   - Los puntos de registro (`index.ts`, `register.ts`, rutas de API, `package.json` scripts) quedan como **UNIÓN** de las dos mitades, sin duplicar注册 ni entradas.
   - Si un conflicto es **de dominio** (reglas de negocio incompatibles: auth multi-tenant, billing, dunning, live-creator-platform), NO lo resuelvas por intuición: reconstruí la intención desde los docs del slice (buscá `docs/` y los briefs `*BRIEF*.md`/`*.md` de auditoría en el repo y en la rama) y **dejá un comentario `docs/qa/GURNARD-RECONCILE-NOTES.md`** con: archivo, conflicto, decisión, motivo y evidencia. Si la decisión requiere un criterio que no está en el repo, **dejá el conflicto resuelto con la opción más conservadora y fail-closed** (RLS/tenant_id primero, nunca relajar una garantía), y anotá la pregunta abierta en el NOTES para el humano.
5. **Migraciones**: si el merge trae migraciones drizzle nuevas o renumeradas, NO las apliques contra ninguna base. Verificá que los nombres/timestamps no colisionen con los de `origin/master` y reportá el estado exacto. Si hay numeración duplicada o archivos `*.sql` con el mismo timestamp en dos ramas, resolvelo renumerando a valores libres y documentá el mapeo viejo→nuevo.
6. **Gates obligatorios del repo PeriodistApp** (los del repo, no los de Dentalogic), con exit code REAL impreso:
   - `npx tsc --noEmit` → **EXIT 0**
   - `npm run build` → **EXIT 0** con salida completa
   - `npx vitest run` sobre los archivos de test tocados por la reconciliación (si la suite completa cuelga o falla por infraestructura, NO la declares verde: reportá exactamente qué corriste y con qué exit code)
   - `git diff --check` → limpio
   - `git status --porcelain` → sólo lo que declarás
   Si `tsc` falla en un archivo que vos no tocaste, **no lo declares preexistente sin prueba**: verificá si tu merge ensanchó un tipo compartido.
7. **Commit** por unidad lógica revisable, mensajes convencionales en español rioplatense, **paths explícitos** (NUNCA `git add -A`, NUNCA `git add .`), sin atribución de IA. Un commit del merge + commits de fix de conflictos documentados.
8. **Push de backup únicamente**: `git push origin HEAD:refs/heads/integ/gurnard-rebase-20261216`. **NUNCA** `git push origin HEAD:master`, nunca `--force`, nunca `git push` a otro remoto.
9. **Reportá** en pantalla y en un `docs/qa/GURNARD-RECONCILE-RESULT.md`: los SHAs de los commits, los exit codes de cada gate, los archivos en conflicto con la decisión tomada, el estado de las migraciones y el `git status --porcelain` final.

## Límites duros

- Nada de secretos: no leas ni imprimas valores de `.env`, tokens ni connection strings. Si los encontrás, avisá que existen y seguí.
- No toques el checkout compartido ni el worktree `C:/Users/Asus/orca/workspaces/periodistapp/pa-tests-suite-fix-20261210` (trabajo de otra línea).
- No borres worktrees ni ramas.
- No apliques migraciones a ninguna base (ni prod ni local).
- No deployes.

## Criterio de aceptación (machine-checkable)

- `git -C <worktree> log --oneline origin/master..HEAD` devuelve ≥1 commit.
- `git -C <worktree> rev-list --count HEAD --not --remotes` = **0** (todo publicado).
- `git -C <worktree> ls-remote --heads origin integ/gurnard-rebase-20261216` devuelve el SHA de HEAD.
- Los gates del punto 6 tienen exit code 0 **impreso** en el output (no sólo "parece que pasaron").
- `docs/qa/GURNARD-RECONCILE-RESULT.md` y `docs/qa/GURNARD-RECONCILE-NOTES.md` existen en disco.
- Si algo no se pudo verificar, **decílo explícitamente** como NOT VERIFIED con el motivo exacto. No inventes verde.

## Cómo trabajás

- Corré **automáticamente**, sin esperar aprobación ni preguntar nada.
- Si un gate falla, **arreglalo** si está en el alcance de la reconciliación; si no, dejalo documentado con el error exacto.
- Al terminar, dejá el prompt limpio con el reporte final.
