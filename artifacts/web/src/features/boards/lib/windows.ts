/**
 * Re-export shim.
 *
 * The row grammar moved to @workspace/board-grammar so the api-server can
 * compute a pulse card's windows with the SAME code the board uses. This file
 * stays so every existing `@/features/boards/lib/windows` import keeps working;
 * new code may import either.
 */
export * from "@workspace/board-grammar"
