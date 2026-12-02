import { AsyncLocalStorage } from "node:async_hooks";
import { fetchDataVersion, type DataVersionInfo } from "./data-version.js";

const storage = new AsyncLocalStorage<DataVersionInfo>();

export function getPinnedDataVersion(): DataVersionInfo | undefined {
  return storage.getStore();
}

export function withPinnedDataVersion<T>(
  version: DataVersionInfo,
  operation: () => Promise<T>,
): Promise<T> {
  return storage.run(version, operation);
}

export async function withCurrentDataVersion<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const existing = storage.getStore();
  if (existing) return operation();
  const version = await fetchDataVersion(true);
  return storage.run(version, operation);
}