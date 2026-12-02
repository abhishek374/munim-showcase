import type { NextFunction, Request, Response } from "express";
import { logger } from "./logger.js";
import { bootDiagnostics } from "./boot-state.js";

export const SERVICE_UNAVAILABLE_MESSAGE =
  "Service temporarily unavailable. Please try again shortly.";

const RETRYABLE_POSTGRES_CODES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
]);

export class ServiceUnavailableError extends Error {
  constructor(
    readonly stage: string,
    cause: unknown,
  ) {
    super(SERVICE_UNAVAILABLE_MESSAGE);
    this.name = "ServiceUnavailableError";
    (this as Error & { cause?: unknown }).cause = cause;
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "");
}

export function isDatabaseUnavailable(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || seen.has(error)) return false;
  if (error instanceof ServiceUnavailableError) return true;
  if (typeof error !== "object") return false;
  seen.add(error);

  const code = errorCode(error);
  if (code?.startsWith("08") || (code && RETRYABLE_POSTGRES_CODES.has(code))) {
    return true;
  }

  const message = errorMessage(error);
  if (
    /connection terminated|connection (?:timed out|timeout|refused|reset)|database .*unavailable|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH/i.test(
      message,
    )
  ) {
    return true;
  }

  const cause = (error as { cause?: unknown }).cause;
  return cause ? isDatabaseUnavailable(cause, seen) : false;
}

export function serviceUnavailableFor(stage: string, error: unknown): unknown {
  return isDatabaseUnavailable(error) ? new ServiceUnavailableError(stage, error) : error;
}

/**
 * Converts expected PostgreSQL and connect-pg-simple availability errors into a
 * non-sensitive API response. It is deliberately usable before pino-http has
 * attached req.log because express-session runs earlier in the middleware chain.
 */
export function handleServiceUnavailableError(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isDatabaseUnavailable(error) || res.headersSent) {
    next(error);
    return;
  }

  const stage = error instanceof ServiceUnavailableError ? error.stage : "session-store";
  const requestLogger = req.log ?? logger;
  // uptimeSec + bootPhase are the difference between "the database blipped"
  // and "this was a cold start" — the question that took three rounds of
  // guessing to answer the last time a conversation start failed.
  const boot = bootDiagnostics();
  requestLogger.error(
    { err: error, stage, uptimeSec: boot.uptimeSec, bootPhase: boot.phase, bootMs: boot.bootMs },
    "Database or session store unavailable",
  );
  res.status(503).json({ error: SERVICE_UNAVAILABLE_MESSAGE });
}