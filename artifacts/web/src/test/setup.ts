import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Unmount between tests. Ask.tsx keeps per-tab state in sessionStorage and
// module-level refs, so a leaked tree from a previous test would carry its
// thread pin into the next one and make failures order-dependent.
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

// jsdom implements neither of these, and the Ask pane calls both while
// rendering messages. Without stubs the component throws before any assertion
// about conversation state can run.
window.HTMLElement.prototype.scrollIntoView = vi.fn();
// recharts' ResponsiveContainer observes its wrapper's size on mount; jsdom
// has no ResizeObserver, so any test that renders a chart needs this stub.
window.ResizeObserver =
  window.ResizeObserver ||
  (class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  } as unknown as typeof ResizeObserver);
window.matchMedia =
  window.matchMedia ||
  ((query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);
