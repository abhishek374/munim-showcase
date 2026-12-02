import { SEMANTIC_LAYER } from "../../../artifacts/api-server/src/features/ask/semantic-layer/schema.js";
const out = Object.values(SEMANTIC_LAYER.tables).map((t: any) => ({
  name: t.name, hidden: !!t.hidden, grain: t.grain ?? null, useWhen: t.useWhen ?? null,
  realSource: t.realSource ?? null, dateColumn: t.dateColumn ?? null,
  dimensions: t.dimensions ?? [], columns: (t.columns ?? []).map((c: any) => c.name),
  metrics: (t.metrics ?? []).map((m: any) => ({ name: m.name, kind: m.spec?.kind })),
}));
process.stdout.write(JSON.stringify(out, null, 1));
