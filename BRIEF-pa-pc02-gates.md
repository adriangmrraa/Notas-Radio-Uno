# BRIEF — PeriodistApp: gates verdes de la pila pc-02 sobre master

## Contexto
- Worktree NUEVO creado desde origin/master (default = master, cf2fac4).
- La pila pc-02 (17 commits) vive publicada en `origin/backup/pa-pc02-recon-20261218` (d2887f4).
- Repo: PeriodistApp (Notas-Radio-Uno). Default branch: master. Remoto de escritura: origin.
- NO trabajes en el checkout compartido: solo este worktree.

## Objetivo UNICO
Dejar los gates de periodistapp VERDES sobre master + la pila pc-02 mergeada, para que el
orquestador pueda integrar a master con evidencia.

## Workflow
1. `git fetch origin` y `git merge --no-ff origin/backup/pa-pc02-recon-20261218`.
   Si hay conflictos: resolvelos conservando los cambios de pc-02 y el lockfile de master
   (keep-master en package-lock.json). No borres trabajo de la pila.
2. Corré los gates y anotá el EXIT CODE REAL de cada uno:
   - `npx tsc --noEmit`
   - `npm run build`
3. Arreglá SOLO los errores/types/build que la pila pc-02 introduce o expone. No refactorices,
   no borres tests, no bajes thresholds, no desactives reglas, no uses `any` para silenciar.
   No toques las migraciones drizzle (las 0004-0009 renumeradas a 0025-0030 ya vienen en la pila):
   NO las apliques, NO las renumeres, NO las borres.
4. Commitá por unidad lógica con PATHS EXPLÍCITOS (nunca `git add -A` ni `git add .`).
   Commits convencionales, español rioplatense, sin atribución de IA. NO hagas push a master
   ni a ningún remoto. NO borres datos ni migres nada.

## Gates finales obligatorios (exit code real, en este worktree)
- `npx tsc --noEmit` → EXIT 0
- `npm run build` → EXIT 0
- `git diff --check` → limpio
- `git status --porcelain` → sólo tus archivos, nada ajeno

Si un gate falla y es preexistente de master (no de la pila), documentalo con exit code real y
NO lo presentes como verde. Nunca inventes un PASS.

## Reporte final (en pantalla)
1. HICE: commits (sha + subject) y qué cambió en cada uno.
2. GATES: exit code real de tsc, build, diff --check, con el conteo/resumen impreso.
3. PENDIENTE: lo que siga rojo y por qué.
4. SHA final de HEAD.

Ejecutá el brief de punta a punta, automáticamente, sin esperar aprobaciones.
