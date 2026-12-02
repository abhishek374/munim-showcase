import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  LineChart,
  Line,
} from "recharts"

type PreviewData = Record<string, unknown> | Array<Record<string, unknown>> | null

interface TileSpec {
  vizType: "line" | "bar" | "stat_card" | "table"
}

export function PreviewChart({ tile, previewData }: { tile: TileSpec; previewData: PreviewData }) {
  if (!previewData) return null

  if (tile.vizType === "line" && Array.isArray(previewData)) {
    const data = previewData as Array<Record<string, unknown>>
    // Real previews (draft_pulse) key the x axis by date; the old fixtures by hour.
    const xKey = ["hour", "date", "label"].find((k) => k in (data[0] ?? {})) ?? "hour"
    const keys = Object.keys(data[0] ?? {}).filter((k) => k !== xKey && k !== "hour" && k !== "date")
    return (
      <ResponsiveContainer width="100%" height={160}>
        <LineChart data={data} margin={{ top: 4, right: 4, left: -20, bottom: 0 }}>
          <XAxis dataKey={xKey} tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
          <YAxis tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
          <Tooltip
            contentStyle={{ backgroundColor: "hsl(var(--card))", borderColor: "hsl(var(--border))", fontSize: 11 }}
          />
          {keys.map((k, i) => (
            <Line key={k} type="monotone" dataKey={k} stroke={i === 0 ? "hsl(var(--primary))" : "hsl(var(--muted-foreground))"} dot={false} strokeWidth={2} />
          ))}
        </LineChart>
      </ResponsiveContainer>
    )
  }

  if (tile.vizType === "bar" && Array.isArray(previewData)) {
    const data = previewData as Array<Record<string, unknown>>
    const labelKey = Object.keys(data[0] ?? {}).find((k) => typeof data[0][k] === "string") ?? "store"
    const valueKey = Object.keys(data[0] ?? {}).find((k) => typeof data[0][k] === "number") ?? "value"
    return (
      <ResponsiveContainer width="100%" height={160}>
        <BarChart data={data} margin={{ top: 4, right: 4, left: -20, bottom: 0 }}>
          <XAxis dataKey={labelKey} tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
          <YAxis tick={{ fontSize: 10, fill: "hsl(var(--muted-foreground))" }} />
          <Tooltip
            contentStyle={{ backgroundColor: "hsl(var(--card))", borderColor: "hsl(var(--border))", fontSize: 11 }}
          />
          <Bar dataKey={valueKey} fill="hsl(var(--primary))" radius={[3, 3, 0, 0]} />
        </BarChart>
      </ResponsiveContainer>
    )
  }

  if (tile.vizType === "table" && Array.isArray(previewData)) {
    const rows = previewData as Array<Record<string, unknown>>
    const cols = Object.keys(rows[0] ?? {})
    return (
      <div className="overflow-x-auto text-xs">
        <table className="w-full">
          <thead>
            <tr className="border-b border-border">
              {cols.map((c) => (
                <th key={c} className="pb-1 pr-3 text-left text-muted-foreground font-medium capitalize">
                  {c.replace(/([A-Z])/g, " $1").trim()}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className="border-b border-border/40 last:border-0">
                {cols.map((c) => (
                  <td key={c} className="py-1.5 pr-3 text-foreground">
                    {typeof row[c] === "number"
                      ? Number(row[c]).toLocaleString("en-IN")
                      : String(row[c] ?? "")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  if (tile.vizType === "stat_card" && previewData && typeof previewData === "object") {
    const data = previewData as Record<string, unknown>
    return (
      <div className="grid grid-cols-2 gap-2">
        {Object.entries(data)
          .filter(([, v]) => typeof v === "number")
          .slice(0, 4)
          .map(([k, v]) => (
            <div key={k} className="bg-muted/30 rounded-md px-3 py-2">
              <p className="text-[10px] text-muted-foreground capitalize">{k.replace(/([A-Z])/g, " $1").trim()}</p>
              <p className="text-sm font-semibold">{Number(v).toLocaleString("en-IN")}</p>
            </div>
          ))}
      </div>
    )
  }

  return null
}
