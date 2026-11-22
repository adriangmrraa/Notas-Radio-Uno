import express from "express";
import http from "http";
import { Server } from "socket.io";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import * as dotenv from "dotenv";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { dirname } from "path";

dotenv.config();

import { runMigrations } from "./db/migrate.js";
import { registerPipelineRoutes } from "./routes/pipeline.js";
import { registerMetaRoutes } from "./routes/meta.js";
import { registerHistoryRoutes } from "./routes/history.js";
import { registerSettingsRoutes } from "./routes/settings.js";
import { registerGenerateRoutes } from "./routes/generate.js";
import { registerCaptureRoutes } from "./routes/capture.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerPipelineConfigRoutes } from "./routes/pipelineConfig.js";
import { registerBrandingRoutes } from "./routes/branding.js";
import { registerProgramRoutes } from "./routes/programs.js";
import { registerConductorRoutes } from "./routes/conductors.js";
import { registerGuestRoutes } from "./routes/guests.js";
import { registerReviewRoutes } from "./routes/review.js";
import { registerAlertRoutes } from "./routes/alerts.js";
import { registerClipRoutes } from "./routes/clips.js";
import { registerPublicRoutes } from "./routes/public.js";
import { registerPublicPageRoutes } from "./routes/publicPages.js";
import { initDossierScheduler } from "./services/dossierService.js";
import { authRouter } from "./routes/auth.js";
import { optionalAuth, viewerWriteGuard } from "./middleware/authz.js";
import { requestIdMiddleware } from "./middleware/requestId.js";
import { log } from "./lib/logger.js";
import { billingRouter } from "./routes/billing.js";
import { teamRouter } from "./routes/team.js";
import { adminRouter } from "./routes/admin.js";
import { featuresRouter } from "./routes/features.js";
import { connectionsRouter } from "./routes/connections.js";
import { jobsRouter } from "./routes/jobs.js";
import { imageEditRouter } from "./routes/imageEdit.js";
import { personsRouter } from "./routes/persons.js";
import { onboardingRouter } from "./routes/onboarding.js";
import { editorialRouter } from "./routes/editorial.js";
import { transmissionsRouter } from "./routes/transmissions.js";
import { liveRouter } from "./routes/live.js";
import { notesRouter } from "./routes/notes.js";
import { publicationsRouter } from "./routes/publications.js";
import { assetsRouter } from "./routes/assets.js";
import { autoPublishRouter } from "./routes/autoPublish.js";
import { socialConnectionsRouter } from "./routes/socialConnections.js";
import { publishJobsRouter } from "./routes/publishJobs.js";
import { publishChannelsRouter } from "./routes/publishChannels.js";
import { jobQueueRouter } from "./routes/jobQueue.js";
import { aiUsageRouter } from "./routes/aiUsage.js";
import { healthRouter } from "./routes/health.js";
import { initJobScheduler } from "./services/jobSchedulerService.js";
import { initClipRenderWorker } from "./services/clipRenderWorker.js";
import { initPublishWorker } from "./services/publishWorker.js";
import { initJobQueueWorker } from "./services/jobQueueWorker.js";
import { initTransmissionScheduler } from "./services/transmissionSchedulerService.js";
import { initNotificationService } from "./services/notificationService.js";
import { initLiveAlertsService } from "./services/liveAlertsService.js";
import { initTransmissionService } from "./services/transmissionService.js";
import { initLiveAnalysisRunner } from "./services/liveAnalysisRunner.js";
import {
  chatIngestionService,
  initChatIngestionService,
} from "./services/chatIngestionService.js";
import { registerTransmissionSocketHandlers } from "./services/transmissionSocketService.js";
import { disconnectDb } from "./db/index.js";
import { registerAllFonts } from "./services/fontService.js";
import { seedPlans } from "./services/planService.js";
import { seedAddons } from "./services/addonService.js";

// ---------------------------------------------------------------------------
// __dirname / __filename (ESM compat)
// ---------------------------------------------------------------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Resolve project root (two levels up from src/server/)
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Transcription file setup
// ---------------------------------------------------------------------------
const OUTPUT_DIR = path.join(PROJECT_ROOT, "output");
const TRANSCRIPTION_FILE = path.join(OUTPUT_DIR, "transcripciones.json");

// Ensure output directory exists
if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

// Clean up .mp3 files from output on startup
try {
  const files = fs.readdirSync(OUTPUT_DIR);
  for (const file of files) {
    if (path.extname(file) === ".mp3") {
      const filePath = path.join(OUTPUT_DIR, file);
      fs.unlinkSync(filePath);
      log.info("Archivo eliminado", { filePath });
    }
  }
} catch (err) {
  log.error("Error al leer el directorio de output", { err });
}

// Reset transcription file
if (fs.existsSync(TRANSCRIPTION_FILE)) {
  fs.unlinkSync(TRANSCRIPTION_FILE);
  log.info("Archivo de transcripciones eliminado.");
}

const initialData = { transcriptions: [] as unknown[] };
fs.writeFileSync(TRANSCRIPTION_FILE, JSON.stringify(initialData, null, 4), "utf-8");
log.info("Archivo JSON de transcripciones inicializado.");

// ---------------------------------------------------------------------------
// Express + Socket.IO setup
// ---------------------------------------------------------------------------
const app = express();
app.set("trust proxy", 1);
const httpServer = http.createServer(app);
const io = new Server(httpServer, {
  cors: {
    // Mismo criterio que la API: orígenes explícitos en producción.
    origin: process.env.FRONTEND_URL
      ? [process.env.FRONTEND_URL, ...(process.env.ALLOWED_ORIGINS ?? "").split(",")]
          .map((o) => o?.trim())
          .filter((o): o is string => Boolean(o))
      : process.env.NODE_ENV === "production"
        ? false
        : true,
    methods: ["GET", "POST"],
    credentials: true,
  },
});

// Socket.IO: autenticación JWT + membresía viva y rooms por tenant /
// transmisión (PD-04). Sin token o con membresía caída → conexión rechazada.
registerTransmissionSocketHandlers(io);

const upload = multer({ dest: path.join(PROJECT_ROOT, "uploads") });
const PORT = parseInt(process.env.PORT || "3001", 10);

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Hardening: headers de seguridad, CORS estricto y rate limit global
// ---------------------------------------------------------------------------

// CSP queda a cargo del hosting del bundle; el resto de los headers de helmet
// se aplican tal cual (HSTS, nosniff, frameguard, referrer-policy, etc.).
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" }, // imágenes/íconos servidos a la landing
}));

/**
 * CORS estricto: sólo los orígenes declarados.
 *   FRONTEND_URL  → origen principal (obligatorio en producción)
 *   ALLOWED_ORIGINS → lista extra separada por comas
 * En desarrollo, sin env, se permite localhost para no romper `npm run dev`.
 */
function buildAllowedOrigins(): string[] {
  const configured = [process.env.FRONTEND_URL, ...(process.env.ALLOWED_ORIGINS ?? "").split(",")]
    .map((origin) => origin?.trim())
    .filter((origin): origin is string => Boolean(origin));

  if (configured.length > 0) return configured;

  if (process.env.NODE_ENV === "production") {
    log.warn("[CORS] FRONTEND_URL no configurada: se rechazan todos los orígenes cruzados.");
    return [];
  }

  return [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://localhost:3001",
  ];
}

const ALLOWED_ORIGINS = buildAllowedOrigins();

app.use(cors({
  origin(origin, callback) {
    // Sin Origin = requests server-to-server, curl o mismo origen.
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    log.warn("[CORS] Origen rechazado", { origin });
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
  maxAge: 600,
}));

// PI-02: request-id + contexto de logging — primero de los middlewares de
// aplicación, antes de optionalAuth y de las rutas: toda línea de log
// emitida dentro de la request lleva el X-Request-Id, y el finish-log
// resume method/path/status/durationMs por petición.
app.use(requestIdMiddleware);

// Stripe exige el body crudo para verificar la firma del webhook. Se monta
// ANTES de express.json(): body-parser marca req._body y el parser JSON lo omite.
app.use("/api/billing/webhook/stripe", express.raw({ type: "*/*" }));

app.use(express.json({ limit: "5mb" }));
app.use(cookieParser());

/** Límite base para toda la API (los endpoints sensibles tienen el suyo). */
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/api/health",
  message: { error: "Demasiadas solicitudes. Esperá un minuto." },
});
app.use("/api", apiLimiter);

// ---------------------------------------------------------------------------
// Autorización global de /api
//   optionalAuth  → deja req.auth disponible sin rechazar rutas públicas
//   viewerWriteGuard → un rol viewer nunca muta (403), salvo su propia cuenta
// ---------------------------------------------------------------------------
app.use("/api", optionalAuth);
app.use("/api", viewerWriteGuard);

// Static files: production client bundle
app.use(express.static(path.join(PROJECT_ROOT, "dist", "client")));

// Static files: public assets (logo, etc.)
app.use(express.static(path.join(PROJECT_ROOT, "public")));

// Serve /output for generated images
app.use("/output", express.static(OUTPUT_DIR));

// Serve /fonts for font files
app.use("/fonts", express.static(path.join(PROJECT_ROOT, "fonts")));

// ---------------------------------------------------------------------------
// Public routes (NO auth) — must be registered BEFORE auth-protected routes
// ---------------------------------------------------------------------------
registerPublicRoutes(app);
registerPublicPageRoutes(app);

// ---------------------------------------------------------------------------
// Health check endpoint — PI-06: reporte real (DB / migraciones / provider IA)
// ---------------------------------------------------------------------------
app.use("/api/health", healthRouter);

// ---------------------------------------------------------------------------
// API route to get transcription file content
// ---------------------------------------------------------------------------
app.get("/api/get-transcriptions", (_req, res) => {
  try {
    const transcriptionData = fs.readFileSync(TRANSCRIPTION_FILE, "utf-8");
    res.json(JSON.parse(transcriptionData));
  } catch (error) {
    log.error("Error al leer el archivo de transcripciones", { err: error });
    res.status(500).json({ transcriptions: [] });
  }
});

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------
app.use("/api/auth", authRouter);
app.use("/api/billing", billingRouter);
app.use("/api/team", teamRouter);
app.use("/api/admin", adminRouter);
app.use("/api/features", featuresRouter);
app.use("/api/connections", connectionsRouter);
app.use("/api/jobs", jobsRouter);
app.use("/api/images", imageEditRouter);
app.use("/api/persons", personsRouter);
app.use("/api/onboarding", onboardingRouter);
app.use("/api/editorial", editorialRouter);
app.use("/api/transmissions", transmissionsRouter);
// PF-06: POST /api/transmissions/:id/notes — paths disjuntos del router anterior.
app.use("/api/transmissions", notesRouter);
app.use("/api/live", liveRouter);
// PF-07: POST /api/publications/:id/quote-flyers — quote-cards con foto real.
app.use("/api/publications", publicationsRouter);
// PF-10: ledger editorial unificado — GET /api/assets, POST /sync, POST /:id/transition.
app.use("/api/assets", assetsRouter);
// PG-03: config de auto-publicación por tenant/programa — GET/PUT/DELETE.
app.use("/api/auto-publish", autoPublishRouter);
// PG-04: conexión de cuentas sociales vía Zernio — connect/callback/list/delete/sync.
app.use("/api/social-connections", socialConnectionsRouter);
// PG-05: cola de publicación vía Zernio — list/detail/enqueue/retry/cancel.
app.use("/api/publish-jobs", publishJobsRouter);
// PG-07: canal de publicación por tenant — modo, estado de migración,
// marca legacy-only de assets.
app.use("/api/publish-channels", publishChannelsRouter);
// PI-01: cola genérica job_queue — list/detail/enqueue/retry/cancel.
app.use("/api/job-queue", jobQueueRouter);
// PI-03: ledger de consumo de IA — resumen tenant-scoped de ai_usage_events.
app.use("/api/ai-usage", aiUsageRouter);

// Initialize background services
initNotificationService(io);
initLiveAlertsService(io);
// F1.5: emisión socket del chat en vivo (live_chat / live_chat_spike).
initChatIngestionService(io);
initTransmissionService(io);
initLiveAnalysisRunner(io);
initJobScheduler(io);
// TODO: si se introduce un flag PROCESS_ROLE (proceso worker vs API-only),
// este scheduler no debe arrancar en el proceso que sólo sirve API.
initTransmissionScheduler(io);
// PF-04: cola de render de clips. Los demás schedulers no tienen env-guard;
// este es el primero — RENDER_WORKER_ENABLED=0 lo apaga (p.ej. proceso
// API-only hasta que exista PROCESS_ROLE).
if (process.env.RENDER_WORKER_ENABLED !== "0") {
  initClipRenderWorker(io);
}
// PG-05: worker de la cola publish_jobs — PUBLISH_WORKER_ENABLED=0 lo apaga
// (mismo patrón que RENDER_WORKER_ENABLED para procesos API-only).
if (process.env.PUBLISH_WORKER_ENABLED !== "0") {
  initPublishWorker(io);
}
// PI-01: worker de la cola genérica job_queue — JOB_QUEUE_WORKER_ENABLED=0
// lo apaga (mismo patrón que RENDER_WORKER_ENABLED / PUBLISH_WORKER_ENABLED).
if (process.env.JOB_QUEUE_WORKER_ENABLED !== "0") {
  initJobQueueWorker(io);
}
initDossierScheduler();

// ---------------------------------------------------------------------------
// Register route modules
// ---------------------------------------------------------------------------
registerPipelineRoutes(app, io);
registerMetaRoutes(app);
registerHistoryRoutes(app, io);
registerSettingsRoutes(app);
registerGenerateRoutes(app, io, upload);
registerCaptureRoutes(app, io, {
  transcriptionFile: TRANSCRIPTION_FILE,
  projectRoot: PROJECT_ROOT,
});
registerAgentRoutes(app);
registerPipelineConfigRoutes(app);
registerBrandingRoutes(app);
registerProgramRoutes(app);
registerConductorRoutes(app);
registerGuestRoutes(app);
registerReviewRoutes(app);
registerAlertRoutes(app);
registerClipRoutes(app);

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
async function gracefulShutdown(): Promise<void> {
  log.info("[Server] Cerrando servidor...");

  // F1.1: detener la ingesta de chat en vivo — flushea la ventana abierta
  // de stats antes de cerrar la DB. Best-effort, nunca bloquea el cierre.
  await chatIngestionService.stopAll().catch((err) => {
    log.error("[Server] Error deteniendo chat ingestion", { err });
  });

  await disconnectDb();

  httpServer.close(() => {
    log.info("[Server] Servidor cerrado.");
    process.exit(0);
  });

  // Force close after 5 seconds
  setTimeout(() => process.exit(1), 5000);
}

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

// ---------------------------------------------------------------------------
// SPA catch-all for client-side routing
// ---------------------------------------------------------------------------
app.get("*", (_req, res) => {
  const indexPath = path.join(PROJECT_ROOT, "dist", "client", "index.html");
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    // In dev mode, Vite handles this
    res.status(404).send("Not found");
  }
});

// ---------------------------------------------------------------------------
// Start listening (after running DB migrations)
// ---------------------------------------------------------------------------
(async () => {
  try {
    await runMigrations();
  } catch (err) {
    log.error("[Server] Error running migrations", { err });
    process.exit(1);
  }

  // Seed de planes y add-ons (Épica B): idempotente, nunca pisa precios
  // ajustados a mano. try/catch — sin DB o con schema viejo el server igual levanta.
  try {
    await seedPlans();
    await seedAddons();
  } catch (err) {
    log.error("[Seed] No se pudo ejecutar el seed de billing", { err });
  }

  // Register all fonts from /fonts directory
  registerAllFonts(PROJECT_ROOT);

  // Diarization provider status
  if (process.env.ASSEMBLYAI_API_KEY) {
    log.info('[Diarization] AssemblyAI configured — speaker diarization enabled');
  } else {
    log.info('[Diarization] AssemblyAI not configured — using Whisper (no diarization)');
  }

  httpServer.listen(PORT, () => {
    log.info(`[Server] Servidor corriendo en http://localhost:${PORT}`, { port: PORT });
  });
})();

export { app, io, httpServer, TRANSCRIPTION_FILE, OUTPUT_DIR, PROJECT_ROOT };
