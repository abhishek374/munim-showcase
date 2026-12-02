/**
 * Ask feature module — ask-service and semantic-layer.
 *
 * Ownership:
 *   - LLM-backed question answering: features/ask/ask-service.ts
 *   - Semantic layer schema + metric registry: features/ask/semantic-layer/
 *   - HTTP routes: features/ask/routes/ask.ts, features/ask/routes/semantic-layer.ts
 *
 * Public API:
 *   - askQuestion(question) — main entry point for BI queries
 *   - AskResult, AskAnswer types
 */

export { askQuestion } from "./ask-service.js";

export type {
  AskResult,
  AskWorking,
  AskMetricRef,
  AskReportSpec,
  AskChartPoint,
} from "./ask-service.js";

export { SEMANTIC_LAYER } from "./semantic-layer/schema.js";
export {
  METRICS_REGISTRY,
  type ReportSpec,
  type VizType,
} from "./semantic-layer/metrics-registry.js";

export { default as askRouter } from "./routes/ask.js";
export { default as semanticLayerRouter } from "./routes/semantic-layer.js";
export { default as conversationRouter } from "./routes/conversation.js";
export { default as skillsRouter } from "./routes/skills.js";
export { seedMetricDictionary } from "./seed-metric-dictionary.js";
