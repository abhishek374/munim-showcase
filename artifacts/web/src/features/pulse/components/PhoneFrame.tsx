// ---- WhatsApp phone chrome ----
export function PhoneFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative mx-auto" style={{ width: 320 }}>
      <div
        className="rounded-[2.5rem] border-4 border-zinc-800 bg-zinc-900 shadow-2xl overflow-hidden"
        style={{ height: 620 }}
      >
        {/* Status bar */}
        <div className="flex items-center justify-between px-6 pt-3 pb-1 bg-[#128C7E]">
          <span className="text-white text-[11px] font-semibold">7:30</span>
          <div className="flex gap-1 items-center">
            <svg width="14" height="10" viewBox="0 0 14 10" fill="white">
              <rect x="0" y="4" width="2" height="6" rx="1" />
              <rect x="3" y="2" width="2" height="8" rx="1" />
              <rect x="6" y="0" width="2" height="10" rx="1" />
              <rect x="9" y="0" width="2" height="10" rx="1" opacity="0.4" />
              <rect x="12" y="0" width="2" height="10" rx="1" opacity="0.4" />
            </svg>
            <svg width="14" height="10" viewBox="0 0 14 10" fill="white">
              <path d="M7 1.5C4.5 1.5 2.3 2.6 0.8 4.3L7 10.5L13.2 4.3C11.7 2.6 9.5 1.5 7 1.5Z" />
            </svg>
          </div>
        </div>

        {/* WhatsApp header bar */}
        <div className="flex items-center gap-3 px-4 py-2 bg-[#128C7E]">
          <div className="w-8 h-8 rounded-full bg-[#25D366] flex items-center justify-center text-white font-bold text-sm">
            G
          </div>
          <div>
            <div className="text-white text-sm font-semibold leading-tight">Munim</div>
            <div className="text-[#B2DFDB] text-[11px]">Business Assistant</div>
          </div>
        </div>

        {/* Chat area */}
        <div
          className="flex flex-col gap-3 px-3 py-3 overflow-y-auto"
          style={{
            height: "calc(100% - 88px)",
            background: "#ECE5DD",
          }}
        >
          {children}
        </div>
      </div>
    </div>
  )
}

// ---- Message bubble ----
export function Bubble({
  text,
  sent,
  time,
  tail,
}: {
  text: React.ReactNode
  sent: boolean
  time: string
  tail?: boolean
}) {
  return (
    <div className={`flex ${sent ? "justify-end" : "justify-start"}`}>
      <div
        className="relative max-w-[85%] rounded-lg px-3 py-2 shadow-sm"
        style={{
          backgroundColor: sent ? "#DCF8C6" : "#FFFFFF",
          borderRadius: tail
            ? sent
              ? "12px 12px 0 12px"
              : "12px 12px 12px 0"
            : "12px",
        }}
      >
        <div className="text-[13px] text-zinc-800 whitespace-pre-line leading-relaxed">{text}</div>
        <div className="text-[10px] text-zinc-500 text-right mt-1">{time}</div>
      </div>
    </div>
  )
}

// ---- Date chip ----
export function DateChip({ label }: { label: string }) {
  return (
    <div className="flex justify-center my-1">
      <span className="bg-white/60 text-zinc-500 text-[11px] px-3 py-0.5 rounded-full shadow-sm">
        {label}
      </span>
    </div>
  )
}

// ---- Render bold/italic WhatsApp-style formatting ----
export function WhatsAppText({ text }: { text: string }) {
  return (
    <>
      {text.split("\n").map((line, i) => (
        <span key={i}>
          <FormattedLine text={line} />
          {i < text.split("\n").length - 1 && <br />}
        </span>
      ))}
    </>
  )
}

function FormattedLine({ text }: { text: string }) {
  const parts = text.split(/(\*[^*]+\*|_[^_]+_)/g)
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("*") && part.endsWith("*")) {
          return <strong key={i}>{part.slice(1, -1)}</strong>
        }
        if (part.startsWith("_") && part.endsWith("_")) {
          return <em key={i} className="text-zinc-500">{part.slice(1, -1)}</em>
        }
        return <span key={i}>{part}</span>
      })}
    </>
  )
}
