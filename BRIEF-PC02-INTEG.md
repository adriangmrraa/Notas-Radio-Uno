# BRIEF-PC02-INTEG (v2 - contexto medido por el orquestador)

Ejecutar END-TO-END, autonomo, sin esperar aprobacion. Repo = este worktree.
NUNCA tocar el checkout compartido. NUNCA `git add -A` ni `git add .` ni `git stash`.
NUNCA correr `npm install` ni `npm ci`: node_modules ya esta provisionado (883 MB).
Si un gate dice que falta una dependencia, REPORTARLO: no instalar.

## 0. CONTEXTO YA MEDIDO (2026-12-01). NO re-litigar, NO re-medir desde cero.

- origin/master = deac4e1 (tree cf238cde2122c48059095f23cd4a2bf2bc0256a7)
- origin/integ/pc02-integ-20261130 = 1e8c0ae (tree f963e459017cb980a2c02315e267f68df583298b)
- merge-base de ambas = aeb068e, y su tree es f963e459... IGUAL al tree de la punta de la rama.
  O sea: la rama NO aporta contenido neto. Los 3 commits terminan en el mismo tree que su base.
- `git merge-tree --write-tree origin/master origin/integ/pc02-integ-20261130` imprime
  cf238cde... (exactamente el tree de master) y sale con codigo 0 => SIN CONFLICTOS.
- El "98 D / 26 M" del `git diff origin/master..rama` es un ARTEFACTO del diff de DOS puntos:
  master avanzo 482 archivos desde aeb068e. En el merge de verdad NO se borra nada.
  La version v1 de este brief alarmaba con "la rama borra 98 archivos, 84k lineas": ESA
  ADVERTENCIA ESTA DESMENTIDA. Ignorarla. NO "restaurar" 98 archivos: eso CREARIA el dano.
- El fix PC-02 ya esta en master: el blob de drizzle/0007_rare_thena.sql es
  7f5fa1d7bb647d33717aa9343c65427c7e5ea22a, IDENTICO en base, en master y en la punta.
  En master, src/server/routes/persons.ts ya trunca con .slice(0, 80).
- La rama NO agrega migraciones drizzle nuevas. No hay ninguna migracion que aplicar.

## 1. PROCEDIMIENTO

1. `git fetch origin` y confirmar que HEAD == origin/master (deac4e1).
2. Si package-lock.json aparece modificado: es residuo del `npm install` de setup (el lock de
   HEAD esta viejo frente a package.json actual). RESTAURARLO con
   `git checkout -- package-lock.json`. NO commitear ese lock.
3. `git merge --no-ff origin/integ/pc02-integ-20261130 -m "merge(pc-02): integrar slice pc-02 sobre master"`
   - Se espera que salga limpio, sin conflictos, y con el MISMO tree que master.
   - Si aparece un conflicto real: resolver KEEP-BOTH (conservar ambos lados) y documentarlo.
   - Si dice "Already up to date": NO inventar commits. Documentarlo y seguir al paso 4.
4. PROBAR QUE NO SE BORRO NADA (PRUEBA CENTRAL, hacela sobre el COMMIT DE MERGE):
   - `MERGE=$(git rev-parse HEAD)`
   - `git diff --name-status origin/master $MERGE` DEBE salir VACIO (0 lineas). Contar y reportar.
   - `git rev-parse $MERGE^{tree}` DEBE ser igual a `git rev-parse origin/master^{tree}`
     (cf238cde2122c48059095f23cd4a2bf2bc0256a7). Si NO coincide, algo se rompio: reportarlo.
   - Si el diff NO esta vacio o el tree difiere: eso SI es un bug del merge -> reportarlo, no silenciarlo.
5. GATES sobre el arbol resultante, en este worktree (exit code real, log a disco):
   a) `npx tsc --noEmit` -> EXIT 0.
   b) `npm run build` -> EXIT 0. Si drizzle-kit generate dice "No schema changes, nothing to
      migrate" => sin drift. Si genera un archivo nuevo => HAY DRIFT: reportarlo como bloqueante.
   c) `npx vitest run` COMPLETO (suite de integracion, NO un subset) -> EXIT 0 con linea de
      resumen "Test Files N passed". Con menos de 1200 MB libres de RAM, correr con
      `--maxWorkers=1 --minWorkers=1` para evitar flakes por carga. Si un test falla por
      timeout/carga: re-correr ese archivo aislado y despues la suite completa con
      `--maxWorkers=1`. Si ambos verdes => reportarlo como FLAKE DE CARGA con las DOS cifras.
   d) `git diff --check` limpio.
   Un gate que no se pudo correr es NO VERIFICADO, nunca verde. Reportar el exit code real.
6. Commits, en este orden y con paths EXPLICITOS:
   - El merge ya es un commit (paso 3). NO lo rehagas, NO lo amendes.
   - Despues, commit aparte SOLO de los artefactos de esta integracion:
     `git add BRIEF-PC02-INTEG.md RESULT-PC02-INTEG.md` y
     `git commit -m "chore(ops): preservar artefactos de integracion pc-02"`
   - Mensajes convencionales, SIN atribucion de IA, sin "Generated with".
   - IMPORTANTE: ese commit de artefactos hace que `git diff --name-status origin/master HEAD`
     muestre 2 archivos (los .md). Eso es lo esperado. La prueba de contenido neutro del
     paso 4 se mide sobre $MERGE, NO sobre HEAD.
7. Escribir RESULT-PC02-INTEG.md en la raiz del worktree con: commits mergeados, sha del merge
   commit, sha de HEAD, `git log --oneline -3`, tree del merge vs tree de master, resultado con
   exit code de cada gate, linea de resumen de vitest, archivos restaurados (si hubo), y veredicto.
8. Push: SOLO la rama de este worktree: `git push -u origin pc02-integ-20261201`.
   PROHIBIDO: push a master, a origin/master, con `push HEAD`, o a cualquier otra rama.
   OJO REMOTES: este repo tiene 3 remotes. `origin` = adriangmrraa/Notas-Radio-Uno (el de
   trabajo real, ESE es el destino). `periodistapp` = adriangmrraa/PeriodistApp-6.0 (OTRO repo:
   NUNCA push ahi, manda el trabajo a otro proyecto). `vps` = el VPS: NO push.
   Usar SIEMPRE el remote explicito `origin` en cada push.
   NO aplicar migraciones a produccion. NO mergear a master. NO deployar. NO tocar .env real.

## 1-bis. ATRIBUCION DE FALLOS (importante)

Este merge NO cambia ni un archivo (arbol resultante == arbol de master). Por lo tanto el
resultado de CUALQUIER gate es identico al de master. Si un gate falla:
- NO lo arregles en esta rama (seria scope creep sobre master).
- NO lo declares "causado por la integracion".
- Reportalo como "estado de master" con su exit code real y el archivo/caso que fallo.
Los gates se corren para PROBAR que la integracion no rompio nada, y para dejar constancia
del estado real del arbol integrated.

## 2. REPORTE FINAL (en pantalla + dentro de RESULT-PC02-INTEG.md)

- sha del merge commit, sha de HEAD, `git log --oneline -3`.
- `git diff --name-status origin/master $MERGE` con el conteo REAL de lineas (esperado: 0).
- tree de $MERGE vs tree de origin/master (esperado: identico).
- tsc exit code, build exit code, vitest linea de resumen + exit code, diff --check.
- `git ls-remote origin refs/heads/pc02-integ-20261201` (verificacion POR LECTURA del push).
- Si algo falla: el fallo real con su exit code. NO inventar verde.
