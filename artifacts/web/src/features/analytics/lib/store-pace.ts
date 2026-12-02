/**
 * Re-export shim.
 *
 * The per-store month pace moved to @workspace/board-grammar so the
 * api-server's server-side flagging scan for the Sales Deep Dive board
 * (features/actions/scan/network-pulse.ts) ranks stores with the SAME
 * function the board-action provider uses here. This file stays so the
 * existing `@/features/analytics/lib/store-pace` import keeps working; new
 * code may import either.
 */
export { buildPaceRows, monthFraming, type PaceRow, type PaceInput } from "@workspace/board-grammar"
