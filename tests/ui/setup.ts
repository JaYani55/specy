/**
 * Vitest setup for jsdom component tests (tests/ui/**).
 *
 * jsdom lacks browser APIs that Radix UI and dnd-kit rely on — stub them
 * globally here so individual tests stay focused on behavior.
 */

import "@testing-library/jest-dom/vitest";

// Radix UI observes element size changes (Position portal content).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (!globalThis.ResizeObserver) {
  (globalThis as Record<string, unknown>).ResizeObserver = ResizeObserverStub;
}

// Radix uses PointerEvent for outside-click detection; jsdom only has MouseEvent.
if (typeof window !== "undefined" && !window.PointerEvent) {
  class PointerEventStub extends MouseEvent {
    pointerId: number;
    pointerType: string;
    isPrimary: boolean;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? "mouse";
      this.isPrimary = params.isPrimary ?? true;
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PointerEventStub as typeof PointerEvent;
}

// Radix calls element.setPointerCapture/releasePointerCapture on triggers.
if (typeof Element !== "undefined" && !Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
}

// Radix lists / ScrollArea scroll calls.
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
