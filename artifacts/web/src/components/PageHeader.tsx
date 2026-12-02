import { type ReactNode } from "react"
import { cn } from "@/lib/utils"

interface PageHeaderProps {
  /** Two-digit section index, e.g. "01" */
  index: string
  /** Small all-caps section label, e.g. "Morning Briefing" */
  section: string
  /** Large display headline */
  title: string
  /** Optional subtitle / description */
  subtitle?: ReactNode
  className?: string
}

/**
 * Standard page header.
 *
 * Was an editorial "winery register" treatment — Barlow Condensed, font-black,
 * uppercase, clamp(40→72px). That newspaper direction was explored and rejected
 * in design review ("it needs to look like a webpage"), so this now follows the
 * v2 spec: a kicker badge above a sentence-case headline.
 *
 * Spec: h1 clamp(26→38px), weight 600, letter-spacing −.02em, Outfit.
 * Kicker: 11px/600 accent text on accent-soft, pill.
 *
 * The prop signature is unchanged so existing callers keep working; `index` now
 * rides inside the kicker rather than as a separate oversized numeral.
 */
export function PageHeader({ index, section, title, subtitle, className }: PageHeaderProps) {
  return (
    <div className={cn("", className)}>
      <span className="kicker">
        {index} · {section}
      </span>

      <h1
        className="mt-4 font-semibold text-foreground"
        style={{
          fontSize: "clamp(26px, 3vw, 38px)",
          lineHeight: 1.1,
          letterSpacing: "-0.02em",
        }}
      >
        {title}
      </h1>

      {subtitle && (
        <p className="mt-2.5 text-sm text-muted-foreground leading-relaxed max-w-[560px]">
          {subtitle}
        </p>
      )}
    </div>
  )
}
