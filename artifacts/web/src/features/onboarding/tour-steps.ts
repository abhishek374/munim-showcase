/**
 * The first-login guided tour — data, not code. Each step names a real
 * `data-tour="<target>"` attribute already sitting on the app's own chrome
 * (see the components list below); the engine (tour-engine.ts) never invents
 * a target, it only points at one.
 *
 * `route` is where the step's target actually lives. The engine auto-navigates
 * there when a step becomes current (so "Start tour" from any page lands on
 * /ask for step one), EXCEPT it never fires that navigation while waiting on a
 * 'tap' step — those steps have no target-navigation of their own; the user's
 * own click is what moves the app, and the engine just waits for the route the
 * FOLLOWING step declares.
 *
 * `advance`:
 *   - 'next'  — a "Next" button on the coachmark moves to the next step.
 *   - 'tap'   — no button; the coachmark waits for the real UI (the thing it
 *               is spotlighting) to be clicked. Usually detected as the
 *               location becoming the next step's `route` — but the click
 *               may instead open something in place (no route change), in
 *               which case the real UI confirms the tap directly via
 *               TOUR_TAP_EVENT (events.ts) rather than declaring a route.
 *               "needs-you-first-ask" is that case: Ask Munim opens a
 *               same-route dock/sheet everywhere now (ActionsAskDock.tsx),
 *               so ActionItem.tsx fires the event itself instead of this
 *               step (or "done") naming a route that will never arrive.
 *
 * Real DOM targets, one per id, and where each was added:
 *   ask-composer              Ask.tsx           — the composer's bordered box
 *   sidebar                   Sidebar.tsx       — the whole rail/drawer <aside>
 *   sidebar-digest            Sidebar.tsx       — the Pulse Digest row
 *   digest-first-card         Digest.tsx        — the first card of the first group
 *   sidebar-actions           Sidebar.tsx       — the "Actions across boards" row
 *   first-action-item         ActionsAcrossBoards.tsx — the first item, first band
 *   sidebar-sales             Sidebar.tsx       — the Sales (network-pulse) board row
 *   stat-band                 SalesBoard.tsx    — the KPI stat band
 *   needs-you-first-item      ActionItem.tsx (via BoardActionsTile/SalesBoard) —
 *                             the first row of Sales's "What needs you today" tile
 *   needs-you-first-whatsapp  ActionItem.tsx    — that row's WhatsApp action button
 *   needs-you-first-ask       ActionItem.tsx    — that row's Ask Munim action button
 *   (needs-you-tile / needs-you-ask-glyph attributes remain in the DOM for a longer
 *    tour later; the shipped tour is capped at about one minute: twelve steps, four taps.)
 *
 * The final step has no real target — TourOverlay renders it as a centered
 * card with no spotlight when it sees this sentinel.
 */
export const TOUR_DONE_TARGET = "__tour-done__"

export type TourAdvance = "next" | "tap"

export interface TourStep {
  id: string
  /** Route the target lives on. Omitted when the target (e.g. the sidebar)
   *  is visible on whatever route the tour is already showing. */
  route?: string
  /** A `data-tour` attribute value, or TOUR_DONE_TARGET for the closing card. */
  target: string
  title: string
  body: string
  advance: TourAdvance
  /**
   * What to call the destination while its target hasn't mounted yet
   * (TourLoadingCard's "Loading …" line). Only meaningful on a step that
   * crosses a real page navigation (i.e. one that declares its own `route`)
   * — those are the ones worth naming specifically (the Pulse Digest, Ask
   * Munim, Actions across boards). Steps reached without navigating (sidebar
   * reveals, row expansions) fall back to TourLoadingCard's generic
   * "the page".
   */
  loadingLabel?: string
}

export const TOUR_STEPS: TourStep[] = [
  {
    id: "ask-composer",
    route: "/ask",
    target: "ask-composer",
    title: "Ask anything, in plain words.",
    body: "Try: which store is below its baseline this week? Munim answers with the numbers, then explains.",
    advance: "next",
    loadingLabel: "Ask Munim",
  },
  {
    id: "sidebar",
    target: "sidebar",
    title: "Everything lives here",
    body: "Your brief, what needs you today, the boards, and Ask.",
    advance: "next",
  },
  {
    id: "sidebar-digest",
    target: "sidebar-digest",
    title: "Pulse Digest",
    body: "Your morning brief, the same card that reaches WhatsApp at 8 a.m. Tap it.",
    advance: "tap",
  },
  {
    id: "digest-first-card",
    route: "/digest",
    target: "digest-first-card",
    title: "One glance",
    body: "Green is fine. Red is where the morning goes.",
    advance: "next",
    loadingLabel: "the Pulse Digest",
  },
  {
    id: "sidebar-actions",
    target: "sidebar-actions",
    title: "Actions across boards",
    body: "What needs you today, ranked by rupees. Tap it.",
    advance: "tap",
  },
  {
    id: "first-action-item",
    route: "/boards/actions",
    target: "first-action-item",
    title: "Open one to see why",
    body: "Why it moved, and what to do about it.",
    advance: "next",
    loadingLabel: "Actions across boards",
  },
  {
    id: "sidebar-sales",
    target: "sidebar-sales",
    title: "One board to start",
    body: "Tap Sales.",
    advance: "tap",
  },
  {
    id: "stat-band",
    route: "/boards/network-pulse",
    target: "stat-band",
    title: "Against its own normal",
    body: "Every number against its own baseline, never a blended average. Any number, Ask Munim for the why.",
    advance: "next",
    loadingLabel: "the Sales board",
  },
  {
    id: "needs-you-first-item",
    target: "needs-you-first-item",
    title: "Act today",
    body: "The board's own read, ranked by rupees. Each item carries what to do.",
    advance: "next",
  },
  {
    id: "needs-you-first-whatsapp",
    target: "needs-you-first-whatsapp",
    title: "Send it to whoever owns it",
    body: "Tap WhatsApp to open a prefilled message for this action — pick the contact or group and send it yourself.",
    advance: "next",
  },
  {
    // No `route`: Ask Munim opens a dock/sheet in place (ActionsAskDock.tsx)
    // rather than navigating, wherever this row happens to be (a board page
    // here, not necessarily /ask). ActionItem.tsx confirms this tap directly
    // via TOUR_TAP_EVENT once it fires — see tour-engine.ts's `confirmTap`.
    id: "needs-you-first-ask",
    target: "needs-you-first-ask",
    title: "Follow up with Munim",
    body: "Tap Ask Munim to open the conversation with this item's question loaded.",
    advance: "tap",
  },
  {
    // Deliberately no `route`: the preceding tap step no longer waits on one
    // (see above), and this closing card has no spotlight of its own to
    // place anywhere — it should show right where the user already is (the
    // dock the previous tap just opened), not yank them to /ask to see it.
    id: "done",
    target: TOUR_DONE_TARGET,
    title: "You're set.",
    body: "Ask the question, or type your own. The brief, actions, boards, and Ask — config lives under the gear when you need it.",
    advance: "next",
  },
]
