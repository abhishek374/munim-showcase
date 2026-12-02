/** The day-0 (and day-1, day-2) offer — a plain bottom sheet, not a modal
 *  dialog: it never blocks the page underneath, matching the tour's own rule
 *  that nothing it draws gets in the way of the app it's introducing. */
export function TourOfferSheet({
  onStart,
  onDismiss,
}: {
  onStart: () => void
  onDismiss: () => void
}) {
  return (
    <div data-tour-offer       className="fixed inset-x-0 bottom-0"
      style={{ zIndex: 200 }}
      role="dialog"
      aria-modal="false"
      aria-label="Take the tour?"
    >
      <div
        className="mx-auto w-full max-w-[480px] border-t sm:border sm:rounded-[16px] sm:mb-6 px-5 py-4 shadow-lg"
        style={{ background: "var(--surface)", borderColor: "var(--rule2)" }}
      >
        <div className="text-[14px] font-bold" style={{ color: "var(--ink)" }}>
          New here? Take the one-minute tour.
        </div>
        <div className="flex items-center gap-2 mt-3">
          <button
            type="button"
            onClick={onStart}
            className="rounded-full px-4 py-1.5 text-[12.5px] font-semibold"
            style={{ background: "var(--acc)", color: "#fff" }}
          >
            Start tour
          </button>
          <button
            type="button"
            onClick={onDismiss}
            className="rounded-full px-3.5 py-1.5 text-[12.5px]"
            style={{ color: "var(--mut)" }}
          >
            Not now
          </button>
        </div>
      </div>
    </div>
  )
}
