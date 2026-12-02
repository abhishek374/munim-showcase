/**
 * RCA diagnostic-pattern memory.
 *
 * Investigations record what proved material and what was a dead end, per
 * primary metric. Future investigations read these as PRIOR KNOWLEDGE —
 * material dimensions get scanned first, known dead ends last — without ever
 * automatically altering the canonical semantic layer (schema.ts stays the
 * reviewed, deliberate model; this table is accumulated experience).
 *
 * Per brand (schema 44): every pattern carries the brand it was learned in
 * (client_id, 'default' = the demo) and priors read only the request's brand —
 * a demo investigation never steers a brand's, nor the reverse. Rows written by
 * pre-44 code have no client_id and are read by no brand.
 *
 * Raw pool queries on purpose: an ancillary memory store, not app domain
 * schema — table DDL lives in lib/ensure-schema.ts (ensureRcaSchema).
 */

import { pool } from "@workspace/db";
import { brandClientId } from "../../lib/brand-context.js";
import { logger } from "../../lib/logger.js";

export interface RcaDimensionRecord {
  dimension: string;
  materiality: number;
  topContributor?: string;
}

export interface RcaPattern {
  question: string;
  primaryMetric: string;
  materialDimensions: RcaDimensionRecord[];
  deadEnds: string[];
  outcome: "explained" | "partial" | "inconclusive" | "not-an-anomaly";
}

/** Fire-and-forget — pattern memory must never fail an answer. */
export async function saveRcaPattern(p: RcaPattern): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO "rca_pattern" ("client_id", "question", "primary_metric", "material_dimensions", "dead_ends", "outcome")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [brandClientId(), p.question, p.primaryMetric, JSON.stringify(p.materialDimensions), JSON.stringify(p.deadEnds), p.outcome],
    );
  } catch (err) {
    logger.warn({ err }, "rca-patterns: save failed — investigation still returned");
  }
}

export interface RcaPriors {
  /** Dimensions that historically explained deltas for this metric — scan first. */
  material: string[];
  /** Dimensions that historically explained nothing — scan last. */
  deadEnds: string[];
  patternCount: number;
}

const PRIOR_WINDOW = 20;

export async function getRcaPriors(primaryMetric: string): Promise<RcaPriors> {
  try {
    const { rows } = await pool.query<{ material_dimensions: RcaDimensionRecord[]; dead_ends: string[] }>(
      `SELECT "material_dimensions", "dead_ends" FROM "rca_pattern"
       WHERE "client_id" = $1 AND "primary_metric" = $2 ORDER BY "created_at" DESC LIMIT $3`,
      [brandClientId(), primaryMetric, PRIOR_WINDOW],
    );
    const materialScore = new Map<string, number>();
    const deadScore = new Map<string, number>();
    for (const r of rows) {
      for (const d of r.material_dimensions ?? []) {
        materialScore.set(d.dimension, (materialScore.get(d.dimension) ?? 0) + d.materiality);
      }
      for (const d of r.dead_ends ?? []) deadScore.set(d, (deadScore.get(d) ?? 0) + 1);
    }
    const material = [...materialScore.entries()].sort((a, z) => z[1] - a[1]).map(([d]) => d);
    // A dimension that has ALSO proved material is not a dead end.
    const deadEnds = [...deadScore.keys()].filter((d) => !materialScore.has(d));
    return { material, deadEnds, patternCount: rows.length };
  } catch (err) {
    logger.warn({ err }, "rca-patterns: prior fetch failed — scanning without priors");
    return { material: [], deadEnds: [], patternCount: 0 };
  }
}
