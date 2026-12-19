/**
 * Behavioral regression test for the event time picker.
 *
 * Replaces the deleted regex-on-source test (tests/timePicker.test.mjs,
 * removed 2026-12-19 — see specs/changes/2026-12-19-test-suite-cleanup-and-
 * performance-test-plan.md) with a real interaction test: repeated hour/
 * minute step adjustments must keep the popover open; a direct selection
 * (preset) must close it.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TimePicker } from "@/components/events/time-picker";

describe("TimePicker", () => {
  const openPicker = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Uhrzeit-Auswahl öffnen" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  };

  it("keeps the popover open while hour steps are applied repeatedly", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TimePicker value="09:00" onChange={onChange} />);

    await openPicker(user);
    const up = screen.getByRole("button", { name: "Stunde erhöhen" });

    await user.click(up);
    await user.click(up);

    // Value followed each step …
    expect(onChange).toHaveBeenNthCalledWith(1, "10:00");
    expect(onChange).toHaveBeenNthCalledWith(2, "11:00");
    // … and the popover is still open (this was the 2026-10-02 regression).
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("keeps the popover open while minute steps are applied", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TimePicker value="09:00" onChange={onChange} />);

    await openPicker(user);
    await user.click(screen.getByRole("button", { name: "Minute erhöhen" }));

    expect(onChange).toHaveBeenCalledWith("09:05");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes the popover on a direct preset selection", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<TimePicker value="09:00" onChange={onChange} />);

    await openPicker(user);
    await user.click(screen.getByRole("button", { name: "14:00" }));

    expect(onChange).toHaveBeenCalledWith("14:00");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
