import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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

const registrationLink = {
  ...form,
  id: 'link-1',
  type: 'registration_links' as const,
  name: 'Team-Zugang',
  slug: null,
  status: 'active',
  aggregateId: 'registration:link-1',
  dependencyCount: 1,
};

async function openAvailable(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Workspace-Inhalte zuweisen' }));
  return screen.findByRole('dialog', { name: 'Nicht zugewiesene Workspace-Inhalte' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.list.mockImplementation((_projectId: string, input: { type: string; assignment: string }) => {
    const row = input.type === 'registration_links' ? registrationLink : form;
    return Promise.resolve({
      rows: [{ ...row, projectId: input.assignment === 'assigned' ? 'project-1' : null }],
      total: 1,
    });
  });
  mocks.assign.mockResolvedValue({
    updatedItems: 1,
    productAggregates: 0,
    eventPages: 0,
    schemas: 0,
    registrationAggregates: 0,
    dependentPages: 0,
  });
  mocks.changed.mockResolvedValue(undefined);
  window.confirm = vi.fn(() => true);
});

describe('ProjectContentInventory', () => {
  it('keeps assigned project content separate and assigns available content in its own dialog', async () => {
    const user = userEvent.setup();
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);

    expect(await screen.findByRole('button', { name: 'Freigeben' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledWith('project-1', expect.objectContaining({ assignment: 'assigned' }));
    expect(mocks.list).not.toHaveBeenCalledWith('project-1', expect.objectContaining({ assignment: 'available' }));

    const dialog = await openAvailable(user);
    const checkbox = await within(dialog).findByRole('checkbox', { name: 'Kontakt auswählen' });
    await user.click(checkbox);
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', {
      items: [{ type: 'forms', id: 'form-1', expectedUpdatedAt: form.updatedAt }],
      targetProjectId: 'project-1',
      reason: 'Projektzuweisung über die Inhaltsübersicht.',
    }));
    expect(mocks.list).toHaveBeenCalledWith('project-1', expect.objectContaining({ assignment: 'available' }));
    expect(mocks.changed).toHaveBeenCalled();
  });

  it('assigns registration links together with their form dependency', async () => {
    const user = userEvent.setup();
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const dialog = await openAvailable(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Registrierung' }));

    const checkbox = await within(dialog).findByRole('checkbox', { name: 'Team-Zugang auswählen' });
    expect(checkbox).toBeEnabled();
    await user.click(checkbox);
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', expect.objectContaining({
      items: [{ type: 'registration_links', id: 'link-1', expectedUpdatedAt: form.updatedAt }],
      targetProjectId: 'project-1',
    })));
    expect(window.confirm).toHaveBeenCalled();
  });

  it('allows registration forms and rejects selecting both sides of the same pair', async () => {
    const user = userEvent.setup();
    const registrationForm = {
      ...form,
      id: 'registration-form-1',
      name: 'Registrierung',
      aggregateId: 'registration:link-1',
      dependencyCount: 1,
    };
    mocks.list.mockResolvedValue({
      rows: [registrationForm, { ...registrationLink, projectId: null }],
      total: 2,
    });
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const dialog = await openAvailable(user);

    const formCheckbox = await within(dialog).findByRole('checkbox', { name: 'Registrierung auswählen' });
    const linkCheckbox = within(dialog).getByRole('checkbox', { name: 'Team-Zugang auswählen' });
    expect(formCheckbox).toBeEnabled();
    await user.click(formCheckbox);
    await user.click(linkCheckbox);
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (2)' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Bitte wähle nur einen der beiden Einträge');
    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it('confirms atomic product aggregate assignment', async () => {
    const user = userEvent.setup();
    const product = {
      ...form,
      id: 'product-1',
      type: 'products' as const,
      name: 'Produkt',
      dependencyCount: 3,
    };
    mocks.list.mockResolvedValue({ rows: [product], total: 1 });
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const dialog = await openAvailable(user);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Produkt auswählen' }));
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Produktaggregat inklusive abhängiger Seiten wird atomar zugewiesen'));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', expect.objectContaining({
      items: [{ type: 'products', id: 'product-1', expectedUpdatedAt: form.updatedAt }],
    })));
  });

  it('includes schema dependencies only after explicit confirmation', async () => {
    const user = userEvent.setup();
    const schema = {
      ...form,
      id: 'schema-1',
      type: 'page_schemas' as const,
      name: 'Produktschema',
      dependencyCount: 3,
    };
    mocks.list.mockResolvedValue({ rows: [schema], total: 1 });
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const dialog = await openAvailable(user);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Produktschema auswählen' }));
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('zusammen mit dem Schema atomar zugewiesen'));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', expect.objectContaining({
      items: [{ type: 'page_schemas', id: 'schema-1', expectedUpdatedAt: form.updatedAt, includeDependencies: true }],
    })));
  });

  it('does not mutate or include dependencies when confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const schema = {
      ...form,
      id: 'schema-1',
      type: 'page_schemas' as const,
      name: 'Produktschema',
      dependencyCount: 3,
    };
    mocks.list.mockResolvedValue({ rows: [schema], total: 1 });
    window.confirm = vi.fn(() => false);
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    const dialog = await openAvailable(user);
    await user.click(within(dialog).getByRole('checkbox', { name: 'Produktschema auswählen' }));
    await user.click(within(dialog).getByRole('button', { name: 'Ausgewählte zuweisen (1)' }));

    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it('shares an assigned row back to the workspace', async () => {
    const user = userEvent.setup();
    render(<ProjectContentInventory projectId="project-1" capabilities={capabilities} onChanged={mocks.changed} />);
    await user.click(await screen.findByRole('button', { name: 'Freigeben' }));

    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('project-1', expect.objectContaining({
      targetProjectId: null,
      items: [{ type: 'forms', id: 'form-1', expectedUpdatedAt: form.updatedAt }],
    })));
  });
});
