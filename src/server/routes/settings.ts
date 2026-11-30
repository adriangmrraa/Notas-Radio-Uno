import type { Express, Request, Response } from "express";

import { requireAuth } from "../middleware/auth.js";
import { getSetting, setSetting } from "../services/databaseService.js";

// ---------------------------------------------------------------------------
// F4.2 — Las keys webhook_nuevo_boton / webhook_viejo_boton /
// webhook_tercer_boton murieron con los endpoints /api/sendWebhook* del
// pipeline manual (routes/generate.ts, borrado). Solo `webhook_pipeline`
// sigue viva: la consumen publishService (canal legacy vivo, PG-07) y el
// AutoPipeline de los scheduled jobs.
// ---------------------------------------------------------------------------
export function registerSettingsRoutes(app: Express): void {
  // ------------------------------------------------------------------
  // GET /api/settings/webhooks
  // ------------------------------------------------------------------
  app.get("/api/settings/webhooks", requireAuth, async (_req: Request, res: Response) => {
    const pipeline =
      (await getSetting("webhook_pipeline")) || process.env.WEBHOOK_URL_PIPELINE || "";

    res.json({ webhook_pipeline: pipeline });
  });

  // ------------------------------------------------------------------
  // POST /api/settings/webhooks
  // ------------------------------------------------------------------
  app.post("/api/settings/webhooks", requireAuth, async (req: Request, res: Response) => {
    const { webhook_pipeline } = req.body as Record<string, string | undefined>;

    if (webhook_pipeline !== undefined) {
      await setSetting("webhook_pipeline", webhook_pipeline);
    }

    res.json({
      success: true,
      message: "Webhooks actualizados correctamente.",
    });
  });
}
