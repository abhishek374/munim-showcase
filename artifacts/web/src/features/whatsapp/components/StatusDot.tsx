import type { WAStatus } from '../types'

export function StatusDot({ status }: { status: WAStatus['status'] }) {
  const colors: Record<WAStatus['status'], string> = {
    connected: 'bg-green-500',
    qr: 'bg-amber-400',
    connecting: 'bg-blue-400 animate-pulse',
    disconnected: 'bg-red-500',
  }
  return <span className={`inline-block w-2.5 h-2.5 rounded-full shrink-0 ${colors[status]}`} />
}
