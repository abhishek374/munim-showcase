import { Link } from "wouter"

/** Any URL with no page. Always offers a way on, never a dead end (20-Nov-2026). */
export default function NotFound() {
  return (
    <div className="flex items-center justify-center h-full flex-col gap-3 px-4 text-center" data-testid="not-found">
      <h1 className="text-[22px] font-semibold" style={{ color: "var(--ink)" }}>This page doesn't exist</h1>
      <p className="text-[13px]" style={{ color: "var(--mut)" }}>The link may be old or cut short.</p>
      <div className="flex gap-2 flex-wrap justify-center">
        <Link href="/ask" className="min-h-9 inline-flex items-center px-4 rounded-[10px] text-[13px] font-medium" style={{ background: "var(--acc)", color: "#fff" }}>
          Go to Ask
        </Link>
        <Link href="/boards/actions" className="min-h-9 inline-flex items-center px-4 rounded-[10px] text-[13px] border" style={{ borderColor: "var(--rule2)", color: "var(--ink)" }}>
          Actions across boards
        </Link>
      </div>
    </div>
  )
}
