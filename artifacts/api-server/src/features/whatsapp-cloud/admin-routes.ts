/**
 * Admin management of the DM allowlist.
 *
 * Backend-only by explicit decision (plan Q1/Q5, answered 2026-09-04): an
 * admin adds a phone number and maps it to a user id directly. There is no
 * self-service linking flow and no verification ceremony — those are future
 * work, and building a stub of them now would create a second, half-real path
 * into the same table.
 *
 * Session-gated (mounted behind requireAuth) AND admin-gated: a row here
 * grants a phone number a Munim user's data access, so an ordinary logged-in
 * teammate must not be able to add one. The gate is SUPER ADMIN (lib/admin.ts):
 * the allowlist spans every brand on the deployment, so a brand's own admin
 * never manages it.
 */
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { logger } from "../../lib/logger.js";
import { isSuperAdminUserId } from "../../lib/admin.js";
import { cloudApiConfigStatus } from "./config.js";
import {
  deleteAllowlistEntry,
  listAllowlist,
  upsertAllowlistEntry,
} from "./identity-store.js";
import { maskPhone } from "./phone.js";

export const whatsappCloudAdminRouter: IRouter = Router();

async function isAdmin(req: Request): Promise<boolean> {
  return isSuperAdminUserId(req.session?.userId);
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (await isAdmin(req)) {
    next();
    return;
  }
  res.status(403).json({
    error:
      "Super admin only. Add your email to ADMIN_EMAILS to manage the WhatsApp DM allowlist.",
  });
}

/**
 * GET /api/whatsapp-cloud/status — is the Cloud API wired up?
 *
 * Booleans only, never values (see cloudApiConfigStatus), so this can be
 * checked from a browser without becoming a way to read secrets.
 */
whatsappCloudAdminRouter.get("/status", requireAdmin, (_req: Request, res: Response) => {
  res.json({ env: cloudApiConfigStatus() });
});

whatsappCloudAdminRouter.get("/allowlist", requireAdmin, async (_req: Request, res: Response) => {
  try {
    res.json({ entries: await listAllowlist() });
  } catch (err) {
    logger.error({ err }, "whatsapp-cloud: allowlist read failed");
    res.status(502).json({ error: "Could not read the allowlist" });
  }
});

whatsappCloudAdminRouter.post("/allowlist", requireAdmin, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    userId?: unknown;
    phone?: unknown;
    label?: unknown;
    enabled?: unknown;
  };

  if (typeof body.userId !== "string" || typeof body.phone !== "string") {
    res.status(400).json({ error: "userId and phone are required" });
    return;
  }

  try {
    const result = await upsertAllowlistEntry({
      userId: body.userId,
      phone: body.phone,
      label: typeof body.label === "string" ? body.label : null,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      createdBy: req.session?.userId ?? "admin",
    });

    if (!result.ok) {
      res.status(400).json({
        error:
          result.reason === "bad-phone"
            ? "That does not look like a phone number. Use the international form, e.g. 919876543210."
            : "No Munim user with that id.",
      });
      return;
    }

    logger.info(
      { phone: maskPhone(result.entry.phone), userId: result.entry.userId },
      "whatsapp-cloud: allowlist entry saved",
    );
    res.status(201).json({ entry: { ...result.entry, phone: result.entry.phone } });
  } catch (err) {
    logger.error({ err }, "whatsapp-cloud: allowlist write failed");
    res.status(502).json({ error: "Could not save the allowlist entry" });
  }
});

whatsappCloudAdminRouter.delete("/allowlist/:id", requireAdmin, async (req: Request, res: Response) => {
  const id = String(req.params["id"] ?? "");
  if (!id) {
    res.status(400).json({ error: "id is required" });
    return;
  }
  try {
    const removed = await deleteAllowlistEntry(id);
    if (!removed) {
      res.status(404).json({ error: "No such allowlist entry" });
      return;
    }
    logger.info({ id }, "whatsapp-cloud: allowlist entry removed");
    res.status(204).end();
  } catch (err) {
    logger.error({ err, id }, "whatsapp-cloud: allowlist delete failed");
    res.status(502).json({ error: "Could not remove the allowlist entry" });
  }
});
