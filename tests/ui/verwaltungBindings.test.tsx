import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { toast } from 'sonner';

const mocks = vi.hoisted(() => ({
  getBindingOverview: vi.fn(),
  listAdminBindings: vi.fn(),
  listAdminDeployTargets: vi.fn(),
  checkBindingProvider: vi.fn(),
  recoverBindingProvider: vi.fn(),
  verifyAdminBinding: vi.fn(),
  detachAdminBinding: vi.fn(),
}));

vi.mock('@/services/adminBindingsService', () => mocks);
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({ userRoles: ['super-admin'], canAccessVerwaltung: true }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import VerwaltungBindings from '@/pages/VerwaltungBindings';

const binding = {
  id: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  projectKey: '33333333-3333-4333-8333-333333333333',
  projectLabel: 'acme/portal',
  handle: 'APP_DB',
  kind: 'sql',
  providerKey: 'pluradash.cf_d1',
  resourceSharing: 'exclusive',
  status: 'ready',
  statusMessage: null,
  lastCheckedAt: '2026-12-26T10:00:00.000Z',
  lastVerifiedAt: '2026-12-26T10:00:00.000Z',
  hasSecretRef: false,
  createdAt: '2026-12-26T09:00:00.000Z',
  updatedAt: '2026-12-26T10:00:00.000Z',
  resourceLabel: 'specy-acme (Schema v5)',
  externalIdPreview: 'd1-…-9f2a',
  providerRegistered: true,
};

const overview = {
  counts: { total: 1, pending: 0, ready: 1, degraded: 0, auth_error: 0, detached: 0, error: 0, unregisteredProvider: 0, unboundResources: 0 },
  registryErrors: [],
  providers: [{
    providerKey: 'pluradash.cf_d1',
    displayName: 'Cloudflare D1 (Managed Edge-DB)',
    pluginId: 'pluradash',
    ownership: 'plugin',
    supportedKinds: ['sql'],
    health: {
      providerKey: 'pluradash.cf_d1',
      displayName: 'Cloudflare D1 (Managed Edge-DB)',
      pluginId: 'pluradash',
      ownership: 'plugin',
      supportedKinds: ['sql'],
      status: 'active',
      summary: 'Verbindung aktiv',
      details: { accountId: 'account-1', secretBinding: 'SS_PLURADASH_D1_API_TOKEN' },
      checkedAt: '2026-12-26T10:00:00.000Z',
    },
    inventoryError: false,
  }],
  deployTargetProviders: [{
    targetKey: 'pluradash.github_app',
    displayName: 'GitHub App',
    pluginId: 'pluradash',
    ownership: 'plugin',
    supportedBindingProviders: null,
  }],
};

const target = {
  id: '44444444-4444-4444-8444-444444444444',
  tenantId: binding.tenantId,
  projectKey: binding.projectKey,
  projectLabel: 'acme/portal',
  deployTargetKey: 'pluradash.github_app',
  targetLabel: 'acme/portal · main',
  isDefault: true,
  status: 'ready',
  lastDeployedAt: null,
  createdAt: binding.createdAt,
  updatedAt: binding.updatedAt,
  providerRegistered: true,
  statusMessage: null,
};

function renderPage() {
  return render(<MemoryRouter><VerwaltungBindings /></MemoryRouter>);
}

describe('VerwaltungBindings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBindingOverview.mockResolvedValue(overview);
    mocks.listAdminBindings.mockResolvedValue({ total: 1, rows: [binding], registryErrors: [] });
    mocks.listAdminDeployTargets.mockResolvedValue({ total: 1, rows: [target], registryErrors: [] });
    mocks.checkBindingProvider.mockResolvedValue({ health: overview.providers[0].health });
    mocks.recoverBindingProvider.mockResolvedValue({ health: overview.providers[0].health, recovery: {} });
    mocks.verifyAdminBinding.mockResolvedValue({ binding });
    mocks.detachAdminBinding.mockResolvedValue({ binding: { ...binding, status: 'detached' } });
  });

  it('renders German provider health and batched project labels without raw config', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('Cloudflare D1 (Managed Edge-DB)')).toBeInTheDocument());
    expect(screen.getByText('Verbindung aktiv')).toBeInTheDocument();
    expect(screen.getByText(/SS_PLURADASH_D1_API_TOKEN/)).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'Projekt-Bindings' }));
    expect(await screen.findByText('acme/portal')).toBeInTheDocument();
    expect(screen.getByText('specy-acme (Schema v5)')).toBeInTheDocument();
    expect(screen.queryByText(/config_json|target_config/)).not.toBeInTheDocument();
  });

  it('applies the binding filters', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(mocks.listAdminBindings).toHaveBeenCalled());
    await user.click(screen.getByRole('tab', { name: 'Projekt-Bindings' }));
    await user.type(screen.getByPlaceholderText('Projekt, Handle oder Ressource…'), 'APP_DB');
    mocks.listAdminBindings.mockClear();
    await user.click(screen.getByRole('button', { name: 'Filtern' }));
    await waitFor(() => expect(mocks.listAdminBindings).toHaveBeenCalledWith(expect.objectContaining({ search: 'APP_DB', limit: 100 })));
  });

  it('verifies a live binding and reloads', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('tab', { name: 'Projekt-Bindings' }));
    const verify = await screen.findByRole('button', { name: 'Prüfen' });
    await user.click(verify);
    await waitFor(() => expect(mocks.verifyAdminBinding).toHaveBeenCalledWith(binding.id));
    expect(toast.success).toHaveBeenCalledWith('Binding geprüft.');
  });

  it('requires a reason and terminally detaches with confirmation', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('tab', { name: 'Projekt-Bindings' }));
    await user.click(await screen.findByRole('button', { name: 'Trennen' }));
    expect(await screen.findByText('Binding trennen?')).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Endgültig trennen' });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText('Grund'), 'Ressource ersetzt');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(mocks.detachAdminBinding).toHaveBeenCalledWith(binding.id, 'Ressource ersetzt'));
  });
});
