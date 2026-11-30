import type { Express, Request, Response } from "express";

import { requireAuth } from "../middleware/auth.js";
import { getSetting, setSetting } from "../services/databaseService.js";

// ---------------------------------------------------------------------------
// F4.2 — Las keys webhook_nuevo_boton / webhook_viejo_boton /
// webhook_tercer_boton murieron con los endpoints /api/sendWebhook* del
// pipeline manual (routes/generate.ts, borrado). Solo `webhook_pipeline`
// sigue viva: la consumen publishService (canal legacy vivo, PG-07).
//
// Reconcile gurnard: la key se lee/escribe CON tenantId — los webhooks son
// settings por tenant (getSetting/setSetting ya lo soportan).
// ---------------------------------------------------------------------------
export function registerSettingsRoutes(app: Express): void {
  // ------------------------------------------------------------------
  // GET /api/settings/webhooks
  // ------------------------------------------------------------------
  app.get("/api/settings/webhooks", requireAuth, async (req: Request, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const pipeline =
      (await getSetting("webhook_pipeline", tenantId)) || process.env.WEBHOOK_URL_PIPELINE || "";

    res.json({ webhook_pipeline: pipeline });
  });

  // ------------------------------------------------------------------
  // POST /api/settings/webhooks
  // ------------------------------------------------------------------
  app.post("/api/settings/webhooks", requireAuth, async (req: Request, res: Response) => {
    const tenantId = req.auth!.tenantId;
    const { webhook_pipeline } = req.body as Record<string, string | undefined>;

    if (webhook_pipeline !== undefined) {
      await setSetting("webhook_pipeline", webhook_pipeline, tenantId);
    }

    res.json({
      success: true,
      message: "Webhooks actualizados correctamente.",
    });
  });
}
