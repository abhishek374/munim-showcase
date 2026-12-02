import type { ReportTile, AgentResponse, BacktestResult } from "./types";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

// ─── API helpers ─────────────────────────────────────────────────────────────

export async function fetchTiles(): Promise<ReportTile[]> {
  const r = await fetch(`${BASE}/api/pulse-config`, { credentials: "include" });
  if (!r.ok) throw new Error("Failed to load tiles");
  return r.json();
}

export async function updateTile(id: string, patch: Partial<ReportTile>): Promise<ReportTile> {
  const r = await fetch(`${BASE}/api/pulse-config/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
    credentials: "include",
  });
  if (!r.ok) throw new Error("Failed to update tile");
  return r.json();
}

export async function deleteTile(id: string): Promise<void> {
  const r = await fetch(`${BASE}/api/pulse-config/${id}`, { method: "DELETE", credentials: "include" });
  if (!r.ok) throw new Error("Failed to delete tile");
}

export async function backtestTile(id: string): Promise<BacktestResult> {
  const r = await fetch(`${BASE}/api/pulse-config/${id}/backtest`, { method: "POST", credentials: "include" });
  if (!r.ok) throw new Error("Backtest failed");
  return r.json();
}

export async function addTile(spec: Omit<ReportTile, "id">): Promise<ReportTile> {
  const r = await fetch(`${BASE}/api/pulse-config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(spec),
    credentials: "include",
  });
  if (!r.ok) throw new Error("Failed to add tile");
  return r.json();
}

export async function runAgent(prompt: string): Promise<AgentResponse> {
  const r = await fetch(`${BASE}/api/pulse-agent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
    credentials: "include",
  });
  if (!r.ok) throw new Error("Agent error");
  return r.json();
}
