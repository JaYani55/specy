/**
 * Smoke-render tests for the shared loading state — the Suspense fallback
 * every lazy route shows while its chunk loads (route-level code splitting,
 * specs/plans/frontend-performance-testing.md §5).
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { LoadingState } from "@/components/ui/LoadingState";
import { ThemeProvider } from "@/contexts/ThemeContext";

const renderLoadingState = (props: Parameters<typeof LoadingState>[0] = {}) =>
  render(
    <ThemeProvider>
      <LoadingState {...props} />
    </ThemeProvider>,
  );

describe("LoadingState", () => {
  it("renders the default variant with a status announcement", () => {
    renderLoadingState();
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("renders each size variant without crashing", () => {
    for (const size of ["sm", "md", "lg"] as const) {
      const { unmount } = renderLoadingState({ size });
      expect(screen.getByRole("status")).toBeInTheDocument();
      unmount();
    }
  });

  it("fills the viewport height when fullHeight is requested", () => {
    const { container } = renderLoadingState({ fullHeight: true });
    expect(container.firstElementChild?.className).toContain("h-screen");
  });
});
