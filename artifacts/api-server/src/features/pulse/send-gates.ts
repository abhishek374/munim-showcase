/**
 * Send gates — one seam for "should this fire send at all, and what to record
 * once it has" (scheduler.ts step 3b). A registry renderer declares a gate
 * here; a renderer without one always sends on schedule, the behaviour every
 * other pulse keeps.
 *
 * Two gates today:
 *   web-flow:live-watch   the hourly "did anything material move since the
 *                         last send" comparator (cards/web-flow-live-watch.ts),
 *                         with its in-memory baseline (material-change-gate.ts).
 *   actions:across-boards the daily "is there anything new, changed or
 *                         recovered since the last send" (HANDOFF §21.4), with
 *                         its baseline IN THE LEDGER — action_insight's
 *                         last_sent_signature / last_sent_at — so a restart
 *                         never re-sends yesterday's list, and a row that
 *                         moved band or rupee bucket reads as changed.
 *
 * Both record only after a confirmed, non-manual send (the scheduler calls
 * onSent then and only then): a skip or a test send never moves a baseline.
 */
import { hasMaterialChange, type WebLiveWatchModel } from "./cards/web-flow-live-watch.js";
import { getLastSentModel, recordSentModel } from "./material-change-gate.js";
import { rowsToSend, type ActionsAcrossBoardsModel, type ActionsPresentation } from "./cards/actions-across-boards.js";
import { markSent } from "../actions/insight-ledger.js";

export interface SendGateInput {
  pulseId: string;
  model: unknown;
  presentation: unknown;
}

export interface SendGate {
  shouldSend(input: SendGateInput): Promise<boolean> | boolean;
  onSent(input: SendGateInput): Promise<void> | void;
}

const GATES: Record<string, SendGate> = {
  "web-flow:live-watch": {
    shouldSend: ({ pulseId, model }) => hasMaterialChange(getLastSentModel(pulseId) as WebLiveWatchModel | null, model as WebLiveWatchModel),
    onSent: ({ pulseId, model }) => recordSentModel(pulseId, model),
  },
  "actions:across-boards": {
    // A delta copy sends only when something is new, changed or recovered; a
    // weekly "everything open" copy always sends (an empty list says so).
    shouldSend: ({ model, presentation }) => {
      const p = presentation as ActionsPresentation | undefined;
      if ((p?.mode ?? "delta") !== "delta") return true;
      return rowsToSend(model as ActionsAcrossBoardsModel, p).length > 0;
    },
    // Every row the message carried is now "sent at this signature" — the
    // delta copy's rows AND, for the weekly copy, everything open, so the next
    // daily send starts from what the reader has actually seen.
    onSent: async ({ model, presentation }) => {
      const rows = rowsToSend(model as ActionsAcrossBoardsModel, presentation as ActionsPresentation | undefined);
      await markSent(rows.filter((r) => r.ledgerKey).map((r) => ({ ledgerKey: r.ledgerKey!, signature: r.signature })));
    },
  },
};

export function sendGateFor(renderer: string): SendGate | undefined {
  return GATES[renderer];
}
