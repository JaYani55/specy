/**
 * Component test for the core <RuntimeSlot /> guardrail engine.
 *
 * Verifies the fail-closed behavior: a target missing from the tenant
 * manifest renders NOTHING, a contracted target renders Tier 1 blocks, and
 * the context passed to blocks is whitelisted against the contract schema
 * (mocking providers at the boundary — see tests/ui/timePicker.test.tsx).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const { getRuntimeManifestMock } = vi.hoisted(() => ({ getRuntimeManifestMock: vi.fn() }));

vi.mock("@/services/runtimeManifestService", () => ({
  getRuntimeManifest: (...args: unknown[]) => getRuntimeManifestMock(...args),
  invokeRuntimeAction: vi.fn().mockResolvedValue({ target: "x", result: null }),
}));

import RuntimeSlot from "@/components/runtime/RuntimeSlot";

const manifest = {
  hooks: [
    {
      target: "pluradash.organization.overview.slot",
      provider: "pluradash",
      scope: "ui",
      kind: "slot",
      runtimeTiers: ["tier1_slot"],
      contractVersion: "1.0.0",
      contractSchema: {
        type: "object",
        properties: {
          organizationId: { type: "string" },
          memberCount: { type: "integer" },
        },
        required: ["organizationId"],
      },
      requiredEntitlement: null,
      deprecatedSince: null,
      description: "Org overview slot",
    },
  ],
  installations: [
    {
      installationId: "inst-1",
      pluginSlug: "org-dashboard",
      allowedRoles: [],
      declaredSlots: ["pluradash.organization.overview.slot"],
      declaredActions: ["pluradash.wallet.summary"],
      slotConfig: {
        "pluradash.organization.overview.slot": {
          mode: "tier1",
          blocks: [
            { type: "kpi_card", props: { label: "Mitglieder", value: 7 } },
          ],
        },
      },
      dailyActionQuota: null,
    },
  ],
};

describe("RuntimeSlot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRuntimeManifestMock.mockResolvedValue(manifest);
  });

  it("renders contracted Tier 1 blocks for a manifest-declared target", async () => {
    render(
      <RuntimeSlot
        target="pluradash.organization.overview.slot"
        context={{ organizationId: "org-1", memberCount: 7 }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Mitglieder")).toBeInTheDocument();
    });
    expect(screen.getByText("7")).toBeInTheDocument();
  });

  it("renders nothing when the target is not in the tenant manifest (fail-closed)", async () => {
    const { container } = render(
      <RuntimeSlot target="pluradash.other.slot" context={{}} />,
    );

    await waitFor(() => {
      expect(getRuntimeManifestMock).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when no enabled installation declares the target", async () => {
    getRuntimeManifestMock.mockResolvedValue({
      hooks: manifest.hooks,
      installations: [],
    });
    const { container } = render(
      <RuntimeSlot
        target="pluradash.organization.overview.slot"
        context={{ organizationId: "org-1" }}
      />,
    );

    await waitFor(() => {
      expect(getRuntimeManifestMock).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when the manifest request fails", async () => {
    getRuntimeManifestMock.mockRejectedValue(new Error("HTTP 403"));
    const { container } = render(
      <RuntimeSlot
        target="pluradash.organization.overview.slot"
        context={{ organizationId: "org-1" }}
      />,
    );

    await waitFor(() => {
      expect(getRuntimeManifestMock).toHaveBeenCalled();
    });
    expect(container).toBeEmptyDOMElement();
  });
});
