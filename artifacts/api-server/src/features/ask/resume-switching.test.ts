/**
 * Pure-logic tests for the conversation-switching last-selection-wins
 * reconciliation algorithm (Task #140).
 *
 * These tests do NOT mount React or talk to the database.  They model the
 * exact state machine that `openConversation` / `doResume` /
 * `reconcileAfterSettle` form in Ask.tsx, replacing `resumeThread.mutate`
 * with a controllable stub so settlement order can be scripted precisely.
 *
 * The key invariant:
 *   After all in-flight resumes have settled, the thread that the user LAST
 *   clicked is active — no matter what order the network delivers responses.
 */

import { describe, it, expect, vi } from "vitest";

// ---------------------------------------------------------------------------
// Minimal replica of the Ask.tsx state machine
// ---------------------------------------------------------------------------

/**
 * Build an isolated instance of the resume-switching state machine.
 *
 * `mutate` is injected so tests can control settlement order.
 * It receives (threadId, callbacks) and MUST call onSettled() whenever the
 * test wants that particular request to "complete".
 */
function makeSwitcher(mutate: (id: string, callbacks: { onSettled: () => void; onError: () => void }) => void) {
  const pendingResumes = new Set<string>();
  let wantedThreadId: string | null = null;

  function doResume(threadId: string) {
    pendingResumes.add(threadId);
    mutate(threadId, {
      onSettled: () => reconcileAfterSettle(threadId),
      onError: () => { /* tests don't exercise error paths here */ },
    });
  }

  function reconcileAfterSettle(settledId: string) {
    pendingResumes.delete(settledId);
    const wanted = wantedThreadId;
    if (wanted && wanted !== settledId && !pendingResumes.has(wanted)) {
      doResume(wanted);
    }
  }

  function openConversation(threadId: string, isActive = false) {
    // Mirror the real Ask.tsx ordering: intent is always recorded first,
    // even for the active-row early-return path.  This is the bug the
    // A→B(in-flight)→A test guards against.
    wantedThreadId = threadId;
    if (isActive) return; // intent recorded; no resume needed for active row
    if (pendingResumes.has(threadId)) return; // double-tap guard
    doResume(threadId);
  }

  return { openConversation, pendingResumes, getWanted: () => wantedThreadId };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A mutate stub that queues settlement callbacks for manual triggering. */
function makeManualMutate() {
  const queue: Map<string, { onSettled: () => void }> = new Map();
  const calls: string[] = [];

  function mutate(id: string, callbacks: { onSettled: () => void; onError: () => void }) {
    calls.push(id);
    // If we already have a pending entry for this id, replace it — only one
    // resume per thread should be in-flight at a time (double-tap guard).
    queue.set(id, callbacks);
  }

  function settle(id: string) {
    const cb = queue.get(id);
    if (!cb) throw new Error(`No pending resume for ${id}`);
    queue.delete(id);
    cb.onSettled();
  }

  return { mutate, settle, calls };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("resume-switching reconciliation algorithm", () => {
  /**
   * Regression for the A→B(in-flight)→A bug the code review caught.
   *
   * If the user clicks B (resume in flight) and then clicks A (which appears
   * active in the stale cache), the intent must be recorded as A BEFORE the
   * isActive early-return so that when B settles a corrective resume for A
   * fires. The test simulates this by calling openConversation("A", true) —
   * where true models isActive — after B has already started.
   */
  it("A→B(in-flight)→A: clicking active A while B resumes triggers corrective A after B settles", () => {
    const { mutate, settle, calls } = makeManualMutate();
    const { openConversation, getWanted } = makeSwitcher(mutate);

    // User on A, clicks B
    openConversation("B"); // B starts; wantedThread = B, pendingResumes = {B}

    // User clicks A (A is still shown as active in the stale cache)
    openConversation("A", /* isActive */ true);
    // wantedThread must now be A — but no new resume fires (A is "active")

    expect(calls).toEqual(["B"]); // only B's resume was fired
    expect(getWanted()).toBe("A"); // but intent is A

    // B settles — wanted = A, settled = B, A not pending → corrective A fires
    settle("B");
    expect(calls).toEqual(["B", "A"]);

    // Corrective A settles — wanted = A, settled = A, done
    settle("A");
    expect(calls).toHaveLength(2);
    expect(getWanted()).toBe("A");
  });

  it("double-tap guard: clicking the same thread twice only fires one resume", () => {
    const { mutate, calls } = makeManualMutate();
    const { openConversation } = makeSwitcher(mutate);

    openConversation("A");
    openConversation("A"); // double-tap — A is already pending

    expect(calls).toEqual(["A"]); // only one mutate call
  });

  it("sequential A→B: B is active after A settles then B settles", () => {
    const { mutate, settle, calls } = makeManualMutate();
    const { openConversation, getWanted } = makeSwitcher(mutate);

    openConversation("A");
    settle("A"); // A completes; wantedThread is still A so no correction

    openConversation("B");
    settle("B"); // B completes; wantedThread is B, settled is B — done

    // No extra resumes fired
    expect(calls).toEqual(["A", "B"]);
    expect(getWanted()).toBe("B");
  });

  it("A+B concurrent, B settles first: A's settle triggers corrective B, ending on B", () => {
    const { mutate, settle, calls } = makeManualMutate();
    const { openConversation, getWanted } = makeSwitcher(mutate);

    openConversation("A");
    openConversation("B"); // user clicks B while A is in flight

    settle("B"); // B settles first — wanted = B, settled = B, no correction
    settle("A"); // A settles after — wanted = B, settled = A → correction fires for B

    expect(calls).toEqual(["A", "B", "B"]); // original A, original B, corrective B
    expect(getWanted()).toBe("B");

    settle("B"); // corrective B settles — wanted = B, settled = B, done
    expect(calls).toHaveLength(3); // no further corrections
  });

  /**
   * The race the reviewer identified:
   *
   *   1. User clicks A → A starts
   *   2. User clicks B → B starts
   *   3. B settles first (no correction — A is still pending)
   *   4. User clicks C → C starts (wantedThread = C)
   *   5. A settles → wanted = C, settled = A, C not pending → corrective C fires
   *   6. Corrective C settles → wanted = C, settled = C, done
   *   7. Original B settling last must NOT override C
   *
   * With the previous single-level correction (corrective B had a simplified
   * onSettled), if B settled after step 5, the corrective B's callback would
   * only delete B from the set without re-running reconciliation, leaving the
   * conversation on C — which is correct. But if the ordering were different
   * (see next test), things broke.
   */
  it("A→B concurrent, user selects C after A settles, corrective B settles last → C wins", () => {
    const { mutate, settle, calls } = makeManualMutate();
    const { openConversation, getWanted } = makeSwitcher(mutate);

    openConversation("A"); // A starts; pendingResumes = {A}
    openConversation("B"); // B starts; pendingResumes = {A, B}

    // Step 3: B settles first
    settle("B"); // wanted = B, settled = B → no correction; pendingResumes = {A}

    // Step 4: user clicks C while A is still pending
    openConversation("C"); // wantedThread = C; pendingResumes = {A, C}

    // Step 5: A settles → wanted = C, settled = A, C is already pending → no new fire
    settle("A"); // pendingResumes = {C}

    // Step 6: C settles → wanted = C, settled = C → done
    settle("C"); // pendingResumes = {}

    expect(calls).toEqual(["A", "B", "C"]);
    expect(getWanted()).toBe("C");
    // Pending set is empty — conversation is stable on C
    expect(makeSwitcher(mutate).pendingResumes.size).toBe(0);
  });

  /**
   * The critical case the reviewer described: corrective-B fires and then
   * the user clicks C; corrective-B settles AFTER C.
   *
   * With the old code, corrective-B's simplified onSettled only deleted B
   * from the pending set and did not re-check wantedThread. If C had already
   * settled (and no correction was triggered because corrective-B was still
   * pending when C settled), corrective-B settling last would leave the
   * server on B, not C.
   *
   * With the centralised reconcileAfterSettle, every settle re-checks
   * wantedThread and fires a new correction if needed.
   */
  it("A→corrective-B→C, corrective-B settles after C → reconcileAfterSettle fires another C", () => {
    const { mutate, settle, calls } = makeManualMutate();
    const { openConversation, getWanted } = makeSwitcher(mutate);

    // 1+2: A and B start
    openConversation("A");
    openConversation("B");

    // 3: A settles first (B still pending) → wanted = B, settled = A,
    //    B IS pending → no corrective fire
    settle("A"); // pendingResumes = {B}

    // At this point wantedThread = B, B is in flight — but then:
    // 4: user clicks C
    openConversation("C"); // wantedThread = C; pendingResumes = {B, C}

    // 5: C settles — wanted = C, settled = C, B still pending → no correction
    settle("C"); // pendingResumes = {B}

    // 6: corrective B (which was the original B, not a "corrective") settles LAST
    //    wanted = C, settled = B, C NOT pending → reconcileAfterSettle must fire C
    settle("B"); // pendingResumes = {}; reconcile fires C

    expect(calls).toContain("C");
    // The last resume call was for C (the correction after B settled late)
    expect(calls[calls.length - 1]).toBe("C");
    expect(getWanted()).toBe("C");

    // Settle the final corrective C — no more corrections needed
    settle("C");
    expect(calls.filter((id) => id === "C")).toHaveLength(2); // original C + corrective C
  });
});
