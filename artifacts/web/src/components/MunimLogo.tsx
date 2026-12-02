import { cn } from "@/lib/utils";
import { useBrand } from "@/lib/brand";

interface MunimLogoProps {
  /** Mark size in px (square). Default 32. */
  size?: number;
  /** Show the client's wordmark and store-count line beside the mark. */
  showWordmark?: boolean;
  className?: string;
}

/**
 * Brand block — the CLIENT's mark and wordmark, not Munim's: Munim is the
 * agent, the client is the brand.
 *
 * Legacy (no brand folder, GET /api/brand → null): the sample business
 * "GG Gifts" with "11 stores" beneath. (The public snapshot replaces the
 * design partner's own mark and wordmark with this placeholder.)
 *
 * A loaded brand: its logo_url as the mark (a monogram when it has none), its
 * display name as the wordmark, and a store count only when it has more than
 * one store.
 */
export function MunimLogo({ size = 32, showWordmark = false, className }: MunimLogoProps) {
  const brand = useBrand();
  if (brand) {
    return (
      <div className={cn("flex items-center gap-[11px] shrink-0", className)}>
        {brand.logoUrl ? (
          <img
            src={brand.logoUrl}
            alt={brand.displayName}
            width={size}
            height={size}
            style={{ display: "block", width: size, height: size, objectFit: "contain" }}
          />
        ) : (
          <span
            aria-label={brand.displayName}
            className="flex items-center justify-center rounded-[9px] font-semibold select-none"
            style={{ width: size, height: size, fontSize: Math.round(size * 0.5), background: "var(--rule)", color: "var(--ink)" }}
          >
            {brand.shortName.slice(0, 1).toUpperCase()}
          </span>
        )}
        {showWordmark && (
          <span className="min-w-0 leading-none select-none">
            <span className="block text-[15px] font-semibold truncate" style={{ color: "var(--ink)" }}>
              {brand.displayName}
            </span>
            {brand.storeCount > 1 && (
              <span className="block text-[11px] mt-[3px]" style={{ color: "var(--mut2)" }}>
                {brand.storeCount} stores
              </span>
            )}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className={cn("flex items-center gap-[11px] shrink-0", className)}>
      <img
        src="/munim-logo.svg"
        alt="GG Gifts"
        width={size}
        height={size}
        style={{ display: "block", width: size, height: size, objectFit: "contain" }}
      />
      {showWordmark && (
        <span className="min-w-0 leading-none select-none">
          <span className="block text-[15px] font-semibold truncate" style={{ color: "var(--ink)" }}>
            GG Gifts
          </span>
          <span className="block text-[11px] mt-[3px]" style={{ color: "var(--mut2)" }}>
            11 stores
          </span>
        </span>
      )}
    </div>
  );
}
