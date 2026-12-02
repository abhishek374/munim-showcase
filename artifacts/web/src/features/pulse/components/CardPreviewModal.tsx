import { motion } from "framer-motion"
import { Image, X } from "lucide-react"

// ── Card preview modal ────────────────────────────────────────────────────────

export function CardPreviewModal({
  src,
  onClose,
}: {
  src: string
  onClose: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="bg-background rounded-2xl shadow-2xl max-w-lg w-full relative overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <div className="flex items-center gap-2">
            <Image className="w-4 h-4 text-muted-foreground" />
            <span className="text-sm font-semibold">Card Preview</span>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-full hover:bg-muted transition-colors"
          >
            <X className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>
        <div className="p-5 flex justify-center bg-[#ECE5DD]">
          <img
            src={src}
            alt="Report card preview"
            className="w-full max-w-[480px] rounded-xl shadow-lg"
          />
        </div>
        <div className="px-5 py-3 border-t border-border bg-muted/40">
          <p className="text-xs text-muted-foreground text-center">
            This is the PNG card that will be sent via WhatsApp
          </p>
        </div>
      </motion.div>
    </div>
  )
}
