// Installing the board as an app (public/manifest.webmanifest). Munim is the one installable
// app (founder, 20-Nov); the d2c site sends people here to install it. Chrome and Edge offer an
// install prompt (beforeinstallprompt); index.html keeps it on window.__munimInstall as soon as it
// fires, because it can arrive before the bundle has loaded. Safari on iPhone has no prompt: the
// person adds it from the Share menu, so the sidebar shows those steps instead.
import { useEffect, useState } from "react"

type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> }

declare global {
  interface Window {
    __munimInstall?: InstallPrompt | null
  }
}

export type Platform = "installed" | "ios" | "android" | "desktop"

export function detectPlatform(): Platform {
  const nav = navigator as Navigator & { standalone?: boolean }
  if (window.matchMedia?.("(display-mode: standalone)").matches || nav.standalone) return "installed"
  const ua = nav.userAgent
  // iPadOS reports a Mac user agent; a touch screen gives it away.
  if (/iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && nav.maxTouchPoints > 1)) return "ios"
  if (/Android/.test(ua)) return "android"
  return "desktop"
}

/** How to install on each platform when the browser offers no install button of its own. */
export const INSTALL_STEPS: Record<Exclude<Platform, "installed">, string> = {
  ios: "In Safari, tap the Share button, then “Add to Home Screen”.",
  android: "In Chrome, open the ⋮ menu and tap “Add to Home screen” (or “Install app”).",
  desktop: "In Chrome or Edge, click the install icon at the right end of the address bar.",
}

/** The browser's install prompt when it has one (Chrome, Edge), and whether the app was just installed. */
export function useInstall(): { install: (() => Promise<void>) | null; installed: boolean } {
  const [prompt, setPrompt] = useState<InstallPrompt | null>(() => window.__munimInstall ?? null)
  const [installed, setInstalled] = useState(false)
  useEffect(() => {
    const onPrompt = (e: Event) => {
      window.__munimInstall = e as InstallPrompt
      setPrompt(e as InstallPrompt)
    }
    const onInstalled = () => {
      window.__munimInstall = null
      setPrompt(null)
      setInstalled(true)
    }
    window.addEventListener("beforeinstallprompt", onPrompt)
    window.addEventListener("appinstalled", onInstalled)
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt)
      window.removeEventListener("appinstalled", onInstalled)
    }
  }, [])
  const install = prompt
    ? async () => {
        await prompt.prompt()
        // A prompt can be shown once; the browser fires a new one later if it is still allowed.
        window.__munimInstall = null
        setPrompt(null)
        if ((await prompt.userChoice).outcome === "accepted") setInstalled(true)
      }
    : null
  return { install, installed }
}
