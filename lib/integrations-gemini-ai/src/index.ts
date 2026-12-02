export { ai, geminiTransport, geminiPolicy } from "./client";
export { generateImage } from "./image";
export { batchProcess, batchProcessWithSSE, isRateLimitError, type BatchOptions } from "./batch";
// The SDK's thinking-level enum, re-exported so callers can set it without depending on @google/genai directly.
export { ThinkingLevel, ServiceTier } from "@google/genai";
