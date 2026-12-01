# BRIEF PA-JOURNAL-ALIGN - delta sobre BRIEF-T_A73E432C.md

LEE PRIMERO BRIEF-T_A73E432C.md y docs/results/RESULT-T_A73E432C.md, ambos en este worktree. Ese trabajo dio NO-GO para vps/main.
CAUSA RAIZ: dialect.js 57-67. migrate() aplica solo si created_at es menor que folderMillis.
PROD tiene 25 filas, max created_at 1795311981800, que es el when de 0024.
Las entradas 0025-0030 tienen when ~1794194-1794195, menores, y el migrator las SALTEA.
Solo 0031 aplica. Quedan 11 objetos ausentes y el server bootea con schema incompleto.
TAREA: en drizzle/meta/_journal.json pon when de 0025, 0026, 0027, 0028, 0029, 0030 mayor que 1795311981800,
creciente entre si, y menor que 1796095116494, que es el when de 0031.
No toques el when de 0024 ni de 0031, ni tag, idx ni breakpoints, ni los snapshots.
Si no se puede ordenar sin tocar 0024 o 0031, para y reporta el conflicto exacto.
VERIFICA con el migrator real scripts/verify-migrations-real-clone.mjs, ya en este worktree,
contra un clon LOCAL de prod con el procedimiento exacto de BRIEF-T_A73E432C.md.
Criterio: psql restore OK con 25 filas; script OK con 32 filas y los 11 objetos presentes;
segunda corrida 32 filas. Reporta exit codes reales y conteos.
GATES: npx tsc --noEmit 0; npx vitest run 0 con conteo real; npm run build 0;
npx drizzle-kit generate sin schema changes y sin desalinear el journal; git diff --check limpio.
Usa NODE_OPTIONS=--max-old-space-size=4096.
INFORME: docs/results/RESULT-PA-JOURNAL-ALIGN.md con tabla when antes y despues de 0024 a 0031,
exit codes reales, journal de 25 a 32, objetos verificados, linea literal VEREDICTO: GO o VEREDICTO: NO-GO,
plan de rollback, y confirmacion de que nada se aplico contra prod.
PROHIBIDO: aplicar migraciones en prod; push a vps/main o a vps; imprimir o loguear DATABASE_URL,
tokens o claves; git add -A, git add ., git stash o git checkout en el checkout compartido; editar snapshots a mano.
ENTREGA: commits convencionales con paths explicitos y push solo de origin/pa-journal-align-20261201. Nunca origin/master.
