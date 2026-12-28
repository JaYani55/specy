import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  assign: vi.fn(),
  changed: vi.fn(),
}));

vi.mock('@/services/projectService', () => ({
  listProjectContentInventory: mocks.list,
  assignProjectContentBatch: mocks.assign,
}));

import { ProjectContentInventory } from '@/components/projects/ProjectContentInventory';

const capabilities = {
  read: true,
  write: true,
  resourcesRead: true,
  resourcesManage: true,
  deploy: true,
  admin: true,
};

const form = {
  id: 'form-1',
  type: 'forms' as const,
  name: 'Kontakt',
  slug: 'kontakt',
  status: 'published',
  projectId: null,
  updatedAt: '2026-12-28T10:00:00.000Z',
  assignable: true,
  blockedReason: null,
  dependencyCount: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({ rows: [form], total: 1 });
  mocks.assign.mockResolvedValue({ updatedItems: 1, productAggregates: 0, eventPages: 0, schemas: 0 });
  mocks.changed.mockResolvedValue(undefined);
  window.confirm = vi.fn(() => true);
});

describe('ProjectContentInventory', () => {
  it('assigns selected content with its optimistic version and refreshes', async () => {
    const user = userEvent.setup();
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const checkbox = await screen.findByRole('checkbox', { name: 'Kontakt auswählen' });
    await user.click(checkbox);
    await user.click(screen.getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', {
      items: [{ type: 'forms', id: 'form-1', expectedUpdatedAt: form.updatedAt }],
      targetProjectId: 'project-1',
      reason: 'Projektzuweisung über die Inhaltsübersicht.',
    }));
    expect(mocks.changed).toHaveBeenCalled();
  });

  it('marks registration forms and generated objects as non-assignable', async () => {
    mocks.list.mockResolvedValue({
      rows: [{
        ...form,
        id: 'registration-1',
        name: 'Registrierung',
        assignable: false,
        blockedReason: 'Registrierungsformulare bleiben workspace-weit.',
      }],
      total: 1,
    });
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    expect(await screen.findByRole('checkbox', { name: 'Registrierung auswählen' })).toBeDisabled();
    expect(screen.getByText('Registrierungsformulare bleiben workspace-weit.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ausgewählte zuweisen' })).toBeDisabled();
  });

  it('shares an assigned row back to the workspace', async () => {
    const user = userEvent.setup();
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    await user.click(await screen.findByRole('tab', { name: 'Zugewiesen' }));
    await user.click(await screen.findByRole('button', { name: 'Freigeben' }));

    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', expect.objectContaining({
      targetProjectId: null,
      items: [{ type: 'forms', id: 'form-1', expectedUpdatedAt: form.updatedAt }],
    })));
  });
});
