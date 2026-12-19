/**
 * Smoke-render for the catch-all 404 route — it is the only page that stays
 * eagerly bundled (tiny, guaranteed reachable for any unknown URL), so a
 * broken render here breaks every unmatched route.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import NotFound from "@/pages/NotFound";

describe("NotFound", () => {
  it("renders the 404 page with a link back home", () => {
    render(
      <MemoryRouter initialEntries={["/definitely-not-a-route"]}>
        <NotFound />
      </MemoryRouter>,
    );

    expect(screen.getByText("404")).toBeInTheDocument();
    expect(screen.getByText("Oops! Page not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Return to Home" })).toHaveAttribute("href", "/");
  });
});
