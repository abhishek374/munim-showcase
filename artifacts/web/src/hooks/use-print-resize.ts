import { useEffect } from 'react';
import { finishPrint, preparePrintSync } from '@/lib/print-prepare';

/**
 * Board print (16-Sep-2026): the print-boundary listeners, mounted once in
 * AppLayout so every page gets them.
 *
 * `beforeprint` runs the synchronous print preparation (lib/print-prepare.ts):
 * the document enters print mode (`html[data-printing]`, under which the
 * board takes the printed column's width and tables their print typography),
 * deferred tiles are told to mount, over-wide tables are fitted, tiles that
 * fit a sheet are marked to print unbroken, and every lazy image is switched
 * to eager so it starts loading. That is what a Ctrl+P print gets; the board
 * menu's own Print item goes through the async `preparePrint` first and
 * waits for the loads. `afterprint` leaves print mode whether the dialog
 * printed or was cancelled; the timer is the belt for a browser that skips
 * `afterprint`, so the screen never stays in print layout.
 *
 * Both events also dispatch a window `resize`. Be clear about what that does
 * NOT do: recharts 2.x's ResponsiveContainer measures with a ResizeObserver
 * on its own container and has no window listener, so the nudge never
 * reached it — that is why the first print's charts kept their screen
 * geometry. The chart fix is index.css (the SVG scales to the printed column
 * through its viewBox) plus print mode's narrowed column, which the menu
 * print gives the observer time to react to; the nudge stays for anything
 * that does listen to the window (the tour overlay).
 *
 * One-way, so no loop: a `resize` event never triggers `beforeprint` or
 * `afterprint` — each print-boundary event fires exactly one resize, once.
 */
export const PRINT_MODE_BELT_MS = 60_000;

export function usePrintResize() {
  useEffect(() => {
    let belt = 0;
    function onAfterPrint() {
      window.clearTimeout(belt);
      finishPrint(document);
      window.dispatchEvent(new Event('resize'));
    }
    function onBeforePrint() {
      preparePrintSync(document);
      window.clearTimeout(belt);
      belt = window.setTimeout(onAfterPrint, PRINT_MODE_BELT_MS);
      window.dispatchEvent(new Event('resize'));
    }
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('afterprint', onAfterPrint);
    return () => {
      window.clearTimeout(belt);
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('afterprint', onAfterPrint);
    };
  }, []);
}
