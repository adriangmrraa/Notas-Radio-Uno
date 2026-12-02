# BRIEF — PeriodistApp: suite de tests roja en master (t_07bb8adf)

## Contexto y alcance
- Tu UNICO directorio de trabajo (ya aislado, no crees otro):
  C:/Users/Asus/Documents/estabilizacion/periodistapp/.worktrees/t_07bb8adf
- Rama actual: periodistapp/t_07bb8adf-periodistapp-arreglar-suite-de-tests-roj
  Ya esta fast-forward a origin/master = 7ad100f. NO cambies de rama, NO mergees, NO rebases.
- Remote `origin` = https://github.com/adriangmrraa/Notas-Radio-Uno.git  (ESTE repo).
  El remote `periodistapp` es OTRO repo: NO pushes ahi nunca.
- Ejecuta TODO de forma autonoma, sin esperar aprobacion. No arranques servers.
  No apliques migraciones drizzle a produccion.

## DIAGNOSTICO YA MEDIDO (verificalo, no lo repitas desde cero)

### PROBLEMA 1 — @electric-sql/pglite ausente (DETERMINISTICO, causa raiz REAL)
- tests/transmissionService.test.ts importa `@electric-sql/pglite` y `drizzle-orm/pglite`.
- package.json NO declara `@electric-sql/pglite`. En package-lock.json existe SOLO como
  peer dep OPCIONAL de drizzle-orm@0.44.7:
      "node_modules/@electric-sql/pglite": { "version": "0.3.15", "optional": true, "peer": true }
- Consecuencia: si el install no materializa ese peer opcional, el import falla y el file
  NO CARGA: "Error: Cannot find package '@electric-sql/pglite'".
  En este worktree hoy esta presente solo por hoisting via @prisma/dev -> pglite-socket -> pglite;
  en el worktree de integracion padre NO estaba, y ahi fallo. Es un bug de INSTALACION, no del test.
- FIX REQUERIDO: declarar `@electric-sql/pglite` explicitamente en devDependencies de package.json,
  version compatible con el peer de drizzle-orm@0.44.7 (">=0.2.0") y con `drizzle-orm/pglite`
  de la version instalada (drizzle-orm@0.44.7 -> node_modules/drizzle-orm/pglite/ existe).
  Version ya resuelta en el lockfile: 0.3.15 (existe 0.3.16). Elegi la que minimice el diff
  del lockfile y funcione con drizzle-orm/pglite.
- LOCKFILE coherente: la entrada de @electric-sql/pglite debe dejar de ser optional/peer y quedar
  alcanzable desde las devDependencies del root. Diff acotado: solo esa entrada + devDependencies
  del root. Si `npm install` genera churn masivo, edita package.json/package-lock.json a mano
  para dejar el diff minimo.
- PRUEBA DE ACEPTACION OBLIGATORIA (es el punto central, no la omitas): INSTALL LIMPIO.
  Corre `npm ci` en este worktree y verifica que `node_modules/@electric-sql/pglite` existe y que
  `npx vitest run tests/transmissionService.test.ts` carga y pasa. Si npm ci falla, reporta el
  error EXACTO; no declares verde sin esta prueba.

### PROBLEMA 2 — flake de localStorage en jsdom (NO determinista)
- tests/layout-drawer.test.tsx (7 tests) falla a veces con:
    TypeError: Cannot read properties of undefined (reading 'getItem')
  en src/client/components/Layout.tsx:53 -> window.localStorage.getItem('periodistapp-theme').
- IMPORTANTE: la hipotesis de la tarjeta ("falta test.environmentOptions.jsdom.url => origen
  opaco") es INCORRECTA en vitest 3.2.4: el env jsdom de vitest ya usa por defecto
  url "http://localhost:3000" (verificado en node_modules/vitest/dist/chunks/index.CmSc2RE5.js
  y con un probe: localStorage = object, location.href = http://localhost:3000/).
  Fijar environmentOptions.jsdom.url NO alcanza por si solo.
- Mecanismo real probable: vitest copia las keys del window jsdom al global del worker con
  populateGlobal/getWindowKeys y FILTRA las keys que ya existen en ese global pero no estan en su
  allow-list. Bajo carga / pools paralelos el global puede venir con `localStorage` ya presente y
  la key queda filtrada -> window.localStorage === undefined (y no un throw de SecurityError:
  con origen opaco jsdom Lanza "localStorage is not available for opaque origins").
- OBLIGATORIO: caracteriza el fallo de forma EMPIRICA (probe propio, archivo temporal) y
  arreglalo a NIVEL DE ENTORNO DE TEST, robusto ante la causa real:
  * PREFERIDO: vitest setupFiles con un guard que GARANTIZA que globalThis.localStorage y
    globalThis.sessionStorage existan y sean funcionales cuando el entorno es jsdom
    (definilos SOLO si faltan; no pises el localStorage real de jsdom si ya existe).
    Registralo en un bloque `test` de vite.config.ts (o un vitest.config.ts) con setupFiles.
  * ACEPTABLE como complemento: test.environmentOptions.jsdom.url explicito.
  * PROHIBIDO tocar src/client/components/Layout.tsx: la app esta bien, el problema es de entorno
    de test. Solo si es IMPOSIBLE el fix de test, y en ese caso justifica por que en el reporte.
  * No rompas tests existentes: el setup file solo debe actuar cuando falta localStorage.
- PRUEBA: layout-drawer.test.tsx debe pasar de forma ESTABLE. Corre la suite completa AL MENOS
  2 veces y el file aislado varias veces; reporta todos los numeros. Objetivo: 0 flakes.

## GATES (exit codes REALES, impresos en el reporte final)
1. `npx vitest run` -> EXIT 0, con linea de resumen "Test Files N passed (N)" y "Tests N passed (N)".
2. `npx tsc --noEmit` -> EXIT 0.
3. `npm run build` -> EXIT 0 y drizzle-kit generate sin drift: "No schema changes, nothing to migrate".
4. `git diff --check` -> limpio (exit 0, sin output).
5. Install limpio: `npm ci` -> EXIT 0 y `node_modules/@electric-sql/pglite` presente (ver problema 1).
Imprimi el exit code de cada gate DENTRO del comando antes de cualquier `exit 0` de wrapper.

## GIT (REGLAS DURAS)
- Trabaja SOLO en C:/Users/Asus/Documents/estabilizacion/periodistapp/.worktrees/t_07bb8adf.
  NUNCA toques el checkout compartido C:/Users/Asus/Documents/estabilizacion/periodistapp.
- NUNCA `git add -A`, NUNCA `git add .`, NUNCA `git stash`, NUNCA `git checkout` de ramas.
  Commits con paths EXPLICITOS.
- Commit por unidad logica, mensajes convencionales (ej. "fix(test): declarar @electric-sql/pglite
  como devDependency", "fix(test): garantizar localStorage en entorno jsdom"),
  SIN atribucion de IA ni "Generated with".
- NO push a master ni a origin/master. Podeis pushear la RAMA como backup:
  `git push -u origin periodistapp/t_07bb8adf-periodistapp-arreglar-suite-de-tests-roj`
  NUNCA al remote `periodistapp`.
- Si npm install genera cambios ajenos en el lockfile, revertilos: el diff final debe tocar solo
  lo del fix.

## RAM
PC de 8 GB, ~1.7 GB libres. Si la suite completa falla por timeout/CPU, re-corre con
`npx vitest run --maxWorkers=1` y reporta AMBAS cifras (no declares "verde" sin el numero).
No dejes procesos colgados.

## REPORTE FINAL (espanol, conciso, sin relleno)
- Que cambiaste, archivo por archivo, con el motivo.
- Los exit codes y las lineas de resumen REALES de cada gate.
- La prueba de install limpio (npm ci) con su exit code.
- Las corridas repetidas de vitest y sus numeros.
- SHA de los commits y confirmacion del push de la rama (si lo hiciste).
- NO inventes resultados: si algo no lo pudiste correr, decilo explicitamente como NO VERIFICADO.

FINALIZACION: cuando todos los gates esten verdes y los commits existen, imprime el reporte final
y quedate quieto. No abras PR, no merges, no deploys.
