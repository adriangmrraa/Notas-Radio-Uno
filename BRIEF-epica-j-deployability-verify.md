# PeriodistApp — verificación preparatoria de `epica-j-deployability`

## Contexto y aislamiento
- Worktree exclusivo: `C:/Users/Asus/orca/workspaces/periodistapp/epica-j-deployability-verify`
- Rama de trabajo: `epica-j-deployability-verify`
- Baseline confirmado: `origin/master` = `39d1bfb`
- Candidata: `origin/epica-j-deployability` = 14 commits adelante y 0 detrás de `origin/master` al despacho.
- Nunca tocar el checkout compartido `C:/Users/Asus/Documents/estabilizacion/periodistapp`.

## Objetivo
Verificá y prepará localmente la integración de la candidata: primero `git fetch origin --quiet`, revalidá los conteos y hacé `git merge --no-ff origin/epica-j-deployability` solamente en esta rama de trabajo. Inspeccioná los 14 commits y el diff para determinar si existe alguna migración, secreto, cambio de infraestructura o riesgo de deploy que requiera bloquear integración.

Si encontrás un defecto concreto y acotado, reparalo con commit convencional y paths explícitos. No inventes alcance ni hagas refactors ajenos.

## Límites
- NO push, NO merge a `master`, NO deploy, NO migraciones aplicadas, NO operaciones destructivas.
- Nunca `git add -A` ni `git add .`; sólo paths explícitos.
- Nunca expongas secretos.

## Gates obligatorios
Corré en el árbol resultante y reportá salida/exit code real:
1. `npx tsc --noEmit`
2. `npm run build`
3. `git diff --check`
4. `git status --porcelain` y `git log --oneline origin/master..HEAD`

## Entrega
Dejá los commits locales en la rama, sin push. Informá: SHA resultante, estado/diff, exit codes de gates, archivos/migraciones relevantes y un veredicto claro `READY-FOR-INTEGRATION` o `INCOMPLETE: <causa>`.
