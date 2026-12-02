const BASE = import.meta.env.BASE_URL.replace(/\/$/, "")

/** GET a demo fixture from /api/demo (public, read-only). */
export async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(`${BASE}${path}`)
  if (!r.ok) throw new Error(`${r.status}`)
  return r.json() as Promise<T>
}

export const demoUrl = (path: string) => `${BASE}${path}`
