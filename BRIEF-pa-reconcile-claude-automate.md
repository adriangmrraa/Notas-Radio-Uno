# BRIEF — PeriodistApp: reconciliar `claude/automate-transcription-publishing-GiWew` contra origin/master

Repo: `C:/Users/Asus/orca/workspaces/periodistapp/pa-reconcile-claude-automate-20261216` (worktree Orca nuevo, branch `pa-reconcile-claude-automate-20261216`, base `origin/master` = cf2fac4).

## Contexto medido (2026-12-16)
`origin/master` = cf2fac4 (ya incluye la reconciliación gurnard→master: `d50e5eb`, `722530b`, `cf2fac4`). La rama objetivo `origin/claude/automate-transcription-publishing-GiWew` está **14 commits por delante** de origin/master (`git rev-list --count origin/master..origin/claude/automate-transcription-publishing-GiWew` = 14) y NO está mergeada. Fue creada por Claude sobre una base vieja: **no se puede mergear directo** sin reconciliar.

## Método
1. `git fetch origin` y studied el diff: `git log --oneline origin/master..origin/claude/automate-transcription-publishing-GiWew` + `git diff --stat origin/master...origin/claude/automate-transcription-publishing-GiWew`.
2. Mergear con `git merge --no-ff origin/claude/automate-transcription-publishing-GiWew`. Resolver conflictos de dominio (transcripción/publicación automática) por UNIÓN funcional: no perder ninguna capacidad ni test. Si un símbolo queda duplicado, unificar en una implementación que conserve ambos comportamientos. No resolver adivinando: si no se puede decidir con el código y los briefs, dejarlo marcado y reportar.
3. Si el merge directo es inviable por conflicto de base (sin base común), reconstruir la línea con `git rebase --onto origin/master <base-antigua> origin/claude/...` o cherry-pick por unidades lógicas explícitas, dejando registro de cada commit y su orden. NO reescribir historia remota: todo en la rama local del worktree.

## Gates obligatorios (exit code real, sin inventar)
- `npx tsc --noEmit` → EXIT 0
- `npm run build` → EXIT 0 con listado de rutas
- Tests de la línea tocada (su suite usa jsdom storage + pglite) → EXIT 0 con conteo impreso
- `git diff --check` → limpio
- E2E sólo si no requiere cuentas de producción; si no puede correr, declarar NOT VERIFIED con el motivo exacto.
- Si el diff trae migraciones drizzle nuevas o renumeradas: NO aplicarlas a ninguna base, reportar como bloqueante y explicar el conflicto de numeración (producción puede estar 7 migraciones adelante).

## Entrega
- Commits en la rama propia del worktree con paths explícitos, mensajes convencionales sin atribución de IA.
- **NO push a master, NO merge a master, NO deploy.** El orquestador revisa diff + gates y después integra.
- Reportar: SHA final, commits integrados, exit code de cada gate, conteo de tests, conflictos resueltos y pendientes, y si hubo migraciones nuevas o renumeradas.

## Límites duros
- El checkout `C:/Users/Asus/Documents/estabilizacion/periodistapp` es SOLO LECTURA: nunca `git add -A`, `git commit`, `git stash` ni `git checkout` ahí. Todo en este worktree.
- Nunca tocar `origin/master` ni `vps`.
- No exponer secretos ni valores de `.env`.
