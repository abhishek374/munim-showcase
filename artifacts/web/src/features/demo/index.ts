// Demo feature — the public, read-only sample workspace (GG Gifts) at /demo/:tab.
export { default as DemoPage } from './pages/DemoPage'
// The visitor demo's guest visit to the full app (/demo/enter): banner, coming-soon screens, Ask limit.
export {
  DemoAskLimit,
  DemoAskPaused,
  DemoComingSoon,
  DemoEnterRedirect,
  DemoGuestBanner,
  guestAskPaused,
  guestComingSoon,
  useDemoGuest,
  type DemoGuestInfo,
} from './components/GuestChrome'
