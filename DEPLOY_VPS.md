# Deploy en VPS — PeriodistApp (estado real, 2026-11-21)

Documentación del despliegue **efectivo** en el VPS de producción/pruebas.
Las guías `DEPLOY_MANUAL.md` (PM2+Nginx) y `DEPLOYMENT_GUIDE.md` (EasyPanel)
son genéricas y NO describen esta instalación.

## Estado actual: MODO TEST en producción

El VPS corre PeriodistApp como entorno de **pruebas con URL pública real**.
Decisiones tomadas para esta etapa (pendientes de revisar antes de uso comercial):

| Decisión | Estado | Cuándo revisarla |
|---|---|---|
| Dominio `sslip.io` (sin dominio propio) | Temporal | Al comprar dominio propio |
| Base Neon dedicada `periodistapp` en el proyecto Neon de dev | Temporal | Migrar a proyecto Neon de producción o Postgres propio |
| `EMAIL_VERIFICATION_REQUIRED=false` (registro auto-verificado, login sin chequeo de email) | Temporal — NO hay sistema de mailing real | Al implementar envío de mails para uso comercial |
| Sin backups automáticos de la DB | Pendiente | Antes de datos reales de clientes |

## Infraestructura

- **VPS**: Hostinger KVM 2 — 2 vCPU, 8 GB RAM, 100 GB disco (~80% usado al 2026-11-21, revisar)
- **OS**: Ubuntu 26.04 LTS — SSH solo por clave (`ssh vps` → `root@189.24.2.143`)
- **Firewall**: ufw solo 22/80/443; fail2ban activo
- **Edge**: Caddy 2 (contenedor `app-caddy-1` del stack dentalogic) es el único dueño de 80/443 y termina TLS automático (Let's Encrypt)

## URL pública

```
https://periodistapp.189.24.2.143.sslip.io
```

`sslip.io` resuelve cualquier subdominio a la IP embebida — dominio gratis y
válido para HTTPS. Funciona mientras la IP del VPS no cambie.

## Arquitectura

```
Internet → Caddy (:443, TLS) → periodistapp-web:3001 → Express + Socket.IO
                                              ├─ sirve frontend React (dist/client)
                                              ├─ API /api/*
                                              └─ workers background (transcripción, publicación)
DB: Neon PostgreSQL (externa, por WebSocket) — NO hay Postgres en el VPS
Volúmenes Docker: periodistapp_web-uploads, periodistapp_web-output
```

Un solo contenedor `periodistapp-web` (el server Express sirve el frontend
estático y corre los workers). Compose project `periodistapp`, separado del
stack `app` de dentalogic — comparten solo la capa de edge (Caddy).

## Deploy (metodología bare-repo + hook)

Igual que dentalogic:

- Bare repo en el VPS: `/opt/periodistapp/repo.git`
- Worktree: `/opt/periodistapp/app`
- Hook `post-receive`: en push a `main` hace checkout y
  `docker compose --env-file deploy/.env up -d --build`
- Remote local `vps` → `vps:/opt/periodistapp/repo.git`

**Deploy de una nueva versión** (desde el worktree local):

```bash
cd C:\Users\Asus\orca\workspaces\periodistapp\kelp
git push vps kelp:main
```

El hook buildea la imagen (`periodistapp-web`) y recrea el contenedor.
Tarda varios minutos (npm ci + vite build + tsc).

## Variables de entorno

Viven en `/opt/periodistapp/app/deploy/.env` (chmod 600, gitignored, fuera
de git). Plantilla documentada en `deploy/env.vps.example`.

Críticas:

- `DATABASE_URL` — Neon `periodistapp` (NO la `neondb` de dev)
- `JWT_SECRET`, `ENCRYPTION_KEY` — secretos propios del deploy
- `FRONTEND_URL` / `ALLOWED_ORIGINS` — la URL sslip
- `EMAIL_VERIFICATION_REQUIRED=false` — modo test (ver tabla arriba)
- API keys de providers IA (deepseek/gemini/openai/xai), AssemblyAI, etc.

## Base de datos

- Proyecto Neon de dev, **database separada `periodistapp`** (creada
  2026-11-21). La `neondb` de dev NO se usa: estaba desactualizada
  (30/58 tablas) y es compartida con experimentos.
- Extensión `vector` (pgvector) instalada manualmente — la migración
  squashed del Dockerfile no la creaba; las migraciones curadas de
  `drizzle/` sí (`0006`).
- Migraciones Drizzle corren solas al boot del container. La imagen
  shippea `drizzle/` curado (fix `c499484`): el Dockerfile NO debe
  regenerar migraciones sin copiar `drizzle/` primero.
- Tracking: `drizzle.__drizzle_migrations` (schema `drizzle`). OJO: el
  fallback `markExistingMigrationsAsApplied` del código escribe en
  `public."__drizzle_migrations"` — esquema distinto, no usar para
  verificar estado.

## Edge / Caddy (PUNTO DÉBIL CONOCIDO)

- Caddy importa `/etc/caddy/sites/*.caddy` (montado desde
  `/opt/edge/sites/` en el host). La ruta de periodistapp es
  `/opt/edge/sites/periodistapp.caddy` → `reverse_proxy periodistapp-web:3001`.
- **El mecanismo `import` + el volumen `/opt/edge/sites` fueron aplicados
  por un deploy del stack dentalogic** (commit que ya estaba en su bare
  repo del VPS). El repo LOCAL de dentalogic no tiene ese commit.
- **Riesgo**: si alguien pushea `main` de dentalogic sin ese cambio, el
  próximo deploy de dentalogic puede eliminar el import/mount y periodistapp
  pierde su ruta pública (las apps siguen vivas internamente).
- Pendiente: volver el edge independiente de dentalogic (Caddy propio o
  config versionada fuera de su repo).

## Verificación

```bash
# Health (DB + migraciones + providers IA)
curl -s https://periodistapp.189.24.2.143.sslip.io/api/health

# Estado de contenedores
ssh vps "docker ps --format '{{.Names}} {{.Status}}'"

# Logs
ssh vps "docker logs periodistapp-web --tail 100 -f"

# SSH
ssh -o BatchMode=yes vps true
```

`/api/health` debe devolver `status: "ok"` con
`migrations: { status: "up", applied: 23, expected: 23 }`.

## Notas operativas

- El Dockerfile usa `npm ci --ignore-scripts` (el postinstall de remotion
  rompe el build sin `remotion/` en contexto) y copia `fonts/` al runtime.
- Disco VPS al ~80%: antes de sumar stacks, limpiar imágenes viejas
  (`docker image prune`) revisando qué no borrar (volúmenes de datos).
- `deploy/.env` NUNCA se commitea. Ante la duda, regenerar secretos.
