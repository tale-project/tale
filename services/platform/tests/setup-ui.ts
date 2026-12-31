import { cleanup, configure } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

// A worker runs many files (`@tale/ui/testing/fresh-file`), and i18next keeps
// its default instance for all of them. Our modules set it up anew for each
// file; what the last file's modules listened to goes with them.
for (const event of ['added', 'initialized', 'languageChanged', 'loaded']) {
  i18next.off(event);
}

afterEach(() => {
  cleanup();
});

// How long `findBy…` and `waitFor` look before they give up. The default of one
// second is over before a busy machine has rendered; what is there is found at
// once either way.
configure({ asyncUtilTimeout: 10_000 });

// jsdom has no layout, so CodeMirror cannot be driven here: every jsdom
// suite edits code fields through a text box with the editor's contract.
// The real editor is proven in Chromium (`*.browser.test.tsx`).
vi.mock('@tale/ui/code-editor', () => import('./utils/code-editor-stand-in'));

// Mock ResizeObserver as a proper class constructor
class MockResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
global.ResizeObserver = MockResizeObserver;

// Mock matchMedia (for reduced motion, dark mode)
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

// Mock IntersectionObserver as a proper class constructor
class MockIntersectionObserver {
  readonly root: Element | null = null;
  readonly rootMargin: string = '';
  readonly thresholds: ReadonlyArray<number> = [];
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  takeRecords = vi.fn(() => []);
}
global.IntersectionObserver =
  MockIntersectionObserver as unknown as typeof IntersectionObserver;

// Mock scrollIntoView
Element.prototype.scrollIntoView = vi.fn();

// Mock element scrolling (jsdom has no layout, so scrollTo is absent)
Element.prototype.scrollTo = vi.fn();

// Mock pointer capture APIs for Radix UI components (e.g., Select)
Element.prototype.hasPointerCapture = vi.fn(() => false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

// Polyfill Blob.text() and Blob.arrayBuffer() missing in jsdom
if (typeof Blob.prototype.text !== 'function') {
  Blob.prototype.text = function () {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result as string));
      reader.addEventListener('error', () => reject(reader.error));
      reader.readAsText(this);
    });
  };
}
if (typeof Blob.prototype.arrayBuffer !== 'function') {
  Blob.prototype.arrayBuffer = function () {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener('load', () =>
        resolve(reader.result as ArrayBuffer),
      );
      reader.addEventListener('error', () => reject(reader.error));
      reader.readAsArrayBuffer(this);
    });
  };
}

// Mock canvas for axe-core icon ligature detection
HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
  measureText: vi.fn(() => ({ width: 0 })),
  fillText: vi.fn(),
  clearRect: vi.fn(),
  getImageData: vi.fn(() => ({ data: [] })),
})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
