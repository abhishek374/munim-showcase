/**
 * Card-scoped pulse context refs (Pulse Studio, 2-Sep).
 *
 * The pulse dock opens with ONE card in context; its MsgContext is
 *   { kind: "pulse-card" | "pulse-wa", ref: "<pulseId>:<cardId>" }
 * — the same `<parent>:<child>` shape the board dock's tile refs use, so the
 * conversation history's `?ref=<pulseId>` prefix filter lists these threads
 * under the pulse for free. Pure so it is unit-tested without a database.
 */
export const PULSE_CARD_KINDS = new Set(["pulse-card", "pulse-wa"]);

export function isPulseCardKind(kind: string | null | undefined): boolean {
  return typeof kind === "string" && PULSE_CARD_KINDS.has(kind);
}

export function pulseCardRef(pulseId: string, cardId: string): string {
  return `${pulseId}:${cardId}`;
}

export function parsePulseCardRef(ref: string | null | undefined): { pulseId: string; cardId: string } | null {
  if (typeof ref !== "string") return null;
  const sep = ref.indexOf(":");
  if (sep <= 0 || sep === ref.length - 1) return null;
  return { pulseId: ref.slice(0, sep), cardId: ref.slice(sep + 1) };
}
