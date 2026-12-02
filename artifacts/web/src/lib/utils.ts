import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatCurrency(value: number): string {
  // Same lakh/crore ladder as the board's inr(): crore with two decimals,
  // promoted before rounding so ₹99.96L prints ₹1.00Cr, never ₹100.0L.
  if (value >= 9995000) {
    return `₹${(value / 10000000).toFixed(2)}Cr`
  }
  if (value >= 100000) {
    return `₹${(value / 100000).toFixed(1)}L`
  }
  return `₹${value.toLocaleString('en-IN')}`
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-IN')
}
