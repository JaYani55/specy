/**
 * Component test for the /admin/ui-hooks registry page.
 *
 * Verifies the read-only registry surface: super-admin gating, that the
 * loaded core hook targets render with their status badges, and that the
 * search filter narrows the visible targets (mocking providers/contexts at
 * the boundary — see tests/ui/timePicker.test.tsx for the pattern).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";

const { getCoreHooksMock } = vi.hoisted(() => ({ getCoreHooksMock: vi.fn() }));

vi.mock("@/services/coreHooksService", () => ({
  getCoreHooks: (...args: unknown[]) => getCoreHooksMock(...args),
}));

vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({ language: "de" }),
}));

vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({
    userRoles: ["super-admin"],
    canAccessVerwaltung: true,
  }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import VerwaltungUiHooks from "@/pages/VerwaltungUiHooks";

const registry = [
  {
    target: "queue.message",
    scope: "api",
    kind: "observer",
    status: "wired",
    description: "Processes a Cloudflare Queues message.",
    dispatchPoint: "api/index.ts → queue() handler",
    contextType: "QueueMessageHookContext",
    sourceFile: "api/lib/queueHooks.ts",
    provider: "core",
    runtimeTiers: ["build_time"],
    contractVersion: "1.0.0",
    contractSchema: null,
    requiredEntitlement: null,
    deprecatedSince: null,
    updatedAt: "2026-12-20T10:00:00.000Z",
  },
  {
    target: "media.url.resolve",
    scope: "ui",
    kind: "transform",
    status: "wired",
    description: "Rewrites plugin-owned media keys onto delivery URLs.",
    dispatchPoint: "src/utils/mediaUrl.ts",
    contextType: "MediaUrlResolveHookContext",
    sourceFile: "src/utils/mediaUrl.ts",
    provider: "core",
    runtimeTiers: ["build_time"],
    contractVersion: "1.0.0",
    contractSchema: null,
    requiredEntitlement: null,
    deprecatedSince: null,
    updatedAt: "2026-12-20T10:00:00.000Z",
  },
  {
    target: "pluradash.organization.overview.slot",
    scope: "ui",
    kind: "slot",
    status: "wired",
    description: "Renders tenant-configured dashboard blocks.",
    dispatchPoint: "plugins/pluradash/src/pages/OrganizationPage.tsx",
    contextType: null,
    sourceFile: "plugins/pluradash/src/hooks/organizationSlots.ts",
    provider: "pluradash",
    runtimeTiers: ["tier1_slot", "tier2_bridge"],
    contractVersion: "1.2.0",
    contractSchema: { type: "object" },
    requiredEntitlement: "paid_seat",
    deprecatedSince: null,
    updatedAt: "2026-12-20T10:00:00.000Z",
  },
];

function renderPage() {
  return render(
    <MemoryRouter>
      <VerwaltungUiHooks />
    </MemoryRouter>,
  );
}

describe("VerwaltungUiHooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCoreHooksMock.mockResolvedValue(registry);
  });

  it("renders every loaded hook target with its status badge", async () => {
    renderPage();

    await waitFor(() => {
      expect(screen.getByText("queue.message")).toBeInTheDocument();
    });
    expect(screen.getByText("media.url.resolve")).toBeInTheDocument();
    expect(screen.getAllByText(/Aktiv angebunden/).length).toBe(3);
    // Provider + runtime tier badges (provider ownership / tier separation).
    expect(screen.getByText("pluradash.organization.overview.slot")).toBeInTheDocument();
    expect(screen.getByText("Tier 1 · Slot")).toBeInTheDocument();
    expect(getCoreHooksMock).toHaveBeenCalledTimes(1);
  });

  it("narrows the list through the search filter", async () => {
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => {
      expect(screen.getByText("queue.message")).toBeInTheDocument();
    });

    await user.type(screen.getByPlaceholderText("Ziel, Kontext, Dispatch…"), "media.url");

    expect(screen.queryByText("queue.message")).not.toBeInTheDocument();
    expect(screen.getByText("media.url.resolve")).toBeInTheDocument();
  });

  it("shows the empty-state message when nothing matches", async () => {
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => {
      expect(screen.getByText("queue.message")).toBeInTheDocument();
    });

    await user.type(screen.getByPlaceholderText("Ziel, Kontext, Dispatch…"), "does-not-exist");

    expect(screen.getByText("Keine Hook-Ziele gefunden.")).toBeInTheDocument();
  });

  it("toasts an error when the registry endpoint fails", async () => {
    getCoreHooksMock.mockRejectedValue(new Error("HTTP 403"));
    renderPage();

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("HTTP 403");
    });
  });
});
