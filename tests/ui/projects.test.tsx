import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  getProject: vi.fn(),
  updateProject: vi.fn(),
  verifyProjectBinding: vi.fn(),
  detachProjectBinding: vi.fn(),
  assignContentScope: vi.fn(),
  archiveProject: vi.fn(),
  restoreProject: vi.fn(),
  deleteProject: vi.fn(),
  deployProject: vi.fn(),
  listProjectContentInventory: vi.fn(),
  assignProjectContentBatch: vi.fn(),
  getPluginHooks: vi.fn(),
  userRoles: ['user'] as string[],
}));

vi.mock('@/services/projectService', () => ({
  listProjects: mocks.listProjects,
  createProject: mocks.createProject,
  getProject: mocks.getProject,
  updateProject: mocks.updateProject,
  verifyProjectBinding: mocks.verifyProjectBinding,
  detachProjectBinding: mocks.detachProjectBinding,
  assignContentScope: mocks.assignContentScope,
  archiveProject: mocks.archiveProject,
  restoreProject: mocks.restoreProject,
  deleteProject: mocks.deleteProject,
  deployProject: mocks.deployProject,
  listProjectContentInventory: mocks.listProjectContentInventory,
  assignProjectContentBatch: mocks.assignProjectContentBatch,
}));
vi.mock('@/contexts/ActiveWorkspaceContext', () => ({
  useActiveWorkspace: () => ({
    activeTenantId: 'tenant-1',
    activeTenant: { id: 'tenant-1', name: 'Acme' },
    loading: false,
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'user-1', roles: mocks.userRoles, claims: {} } }),
}));
vi.mock('@/plugins/loader', () => ({ getPluginHooks: mocks.getPluginHooks }));
vi.mock('@/components/ui/LoadingState', () => ({ LoadingState: () => <div>Lädt…</div> }));

import Projects from '@/pages/Projects';
import ProjectDetail from '@/pages/ProjectDetail';
import { ProjectSections } from '@/components/projects/ProjectSections';

const capabilities = {
  read: true,
  write: true,
  resourcesRead: true,
  resourcesManage: true,
  deploy: true,
  admin: true,
};

const project = {
  id: 'project-1',
  tenantId: 'tenant-1',
  slug: 'website',
  name: 'Website',
  status: 'active' as const,
  createdAt: '2026-12-27T09:00:00.000Z',
  updatedAt: '2026-12-27T09:00:00.000Z',
  capabilities,
  counts: { bindings: 1, deployTargets: 0, pages: 2, forms: 0, pageSchemas: 1, objects: 1 },
};

const binding = {
  id: 'binding-1',
  projectId: 'project-1',
  handle: 'APP_DB',
  kind: 'sql',
  providerKey: 'pluradash.cf_d1',
  resourceSharing: 'exclusive',
  status: 'ready',
  statusMessage: 'Bereit.',
  hasSecretRef: false,
  lastCheckedAt: null,
  lastVerifiedAt: null,
  createdAt: project.createdAt,
  updatedAt: project.updatedAt,
};

const detail = { project, resources: { bindings: [binding], deployTargets: [] } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userRoles = ['user'];
  mocks.getPluginHooks.mockReturnValue([]);
  mocks.listProjects.mockResolvedValue({ rows: [project], total: 1, capabilities });
  mocks.createProject.mockResolvedValue(project);
  mocks.getProject.mockResolvedValue(detail);
  mocks.verifyProjectBinding.mockResolvedValue(binding);
  mocks.listProjectContentInventory.mockResolvedValue({ rows: [], total: 0 });
  mocks.assignProjectContentBatch.mockResolvedValue({ updatedItems: 0, productAggregates: 0, eventPages: 0, schemas: 0, registrationAggregates: 0, dependentPages: 0 });
});

describe('Projects page', () => {
  it('renders server capabilities and creates a project', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Projektname'), 'Portal');
    expect(screen.getByLabelText('Projekt-Slug')).toHaveValue('portal');
    await user.click(screen.getByRole('button', { name: 'Projekt erstellen' }));
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledWith('tenant-1', { name: 'Portal', slug: undefined }));
  });

  it('auto-generates the slug until the user edits it manually', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    await screen.findByText('Website');
    await user.type(screen.getByLabelText('Projektname'), 'Ärger im Portal');
    expect(screen.getByLabelText('Projekt-Slug')).toHaveValue('aerger-im-portal');
    await user.clear(screen.getByLabelText('Projekt-Slug'));
    await user.type(screen.getByLabelText('Projekt-Slug'), 'custom-slug');
    await user.type(screen.getByLabelText('Projektname'), ' X');
    expect(screen.getByLabelText('Projekt-Slug')).toHaveValue('custom-slug');
    await user.click(screen.getByRole('button', { name: 'Projekt erstellen' }));
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledWith(
      'tenant-1',
      expect.objectContaining({ slug: 'custom-slug' }),
    ));
  });

  it('hides creation without projects.write', async () => {
    const readOnly = { ...capabilities, write: false };
    mocks.listProjects.mockResolvedValue({ rows: [], total: 0, capabilities: readOnly });
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Keine Projekte gefunden.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Projektname')).not.toBeInTheDocument();
  });

  it('hides archived lifecycle actions without workspace admin capability', async () => {
    const readOnly = { ...capabilities, write: false, admin: false };
    const archived = {
      ...project,
      id: 'project-2',
      name: 'Altprojekt',
      slug: 'altprojekt',
      status: 'archived' as const,
      capabilities: readOnly,
    };
    mocks.listProjects.mockImplementation((_tenantId: string, filter?: { status?: string }) =>
      Promise.resolve(filter?.status === 'archived'
        ? { rows: [archived], total: 1, capabilities: readOnly }
        : { rows: [], total: 0, capabilities: readOnly }));
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    await user.click(await screen.findByRole('tab', { name: 'Archiviert' }));

    expect(await screen.findByText('Altprojekt')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Wiederherstellen' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Endgültig löschen' })).not.toBeInTheDocument();
  });

  it('separates archived projects and exposes restore and hard-delete actions', async () => {
    const archived = { ...project, id: 'project-2', name: 'Altprojekt', slug: 'altprojekt', status: 'archived' as const };
    mocks.listProjects.mockImplementation((_tenantId: string, filter?: { status?: string }) =>
      Promise.resolve(filter?.status === 'archived'
        ? { rows: [archived], total: 1, capabilities }
        : { rows: [project], total: 1, capabilities }));
    mocks.restoreProject.mockResolvedValue({ ...archived, status: 'active' });
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(screen.queryByText('Altprojekt')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Archiviert' }));
    expect(await screen.findByText('Altprojekt')).toBeInTheDocument();
    expect(screen.queryByText('Website')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Endgültig löschen' })).toHaveAttribute('href', '/projects/project-2#project-delete');
    await user.click(screen.getByRole('button', { name: 'Wiederherstellen' }));
    await waitFor(() => expect(mocks.restoreProject).toHaveBeenCalledWith('project-2'));
  });

  it('loads subsequent pages and resets the offset when filters change', async () => {
    const secondPageProject = { ...project, id: 'project-2', name: 'Zweitseite', slug: 'zweitseite' };
    mocks.listProjects.mockImplementation((_tenantId: string, filter?: { offset?: number }) =>
      Promise.resolve((filter?.offset ?? 0) === 0
        ? { rows: [project], total: 51, capabilities }
        : { rows: [secondPageProject], total: 51, capabilities }));
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(mocks.listProjects).toHaveBeenLastCalledWith('tenant-1', {
      status: 'active', search: '', limit: 50, offset: 0,
    });

    await user.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(await screen.findByText('Zweitseite')).toBeInTheDocument();
    expect(mocks.listProjects).toHaveBeenLastCalledWith('tenant-1', {
      status: 'active', search: '', limit: 50, offset: 50,
    });
    expect(screen.getByText('Seite 2 von 2 · 51 gesamt')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weiter' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Zurück' }));
    expect(await screen.findByText('Website')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(await screen.findByText('Zweitseite')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Name oder Slug'), 'Portal');
    await waitFor(() => expect(mocks.listProjects).toHaveBeenLastCalledWith('tenant-1', {
      status: 'active', search: 'Portal', limit: 50, offset: 0,
    }));
  });
});

describe('ProjectSections', () => {
  it('filters capabilities and duplicates and isolates a broken plugin section', async () => {
    function Good() { return <div>Plugin-Bereich</div>; }
    function RoleGood() { return <div>Rollen-Bereich</div>; }
    function Broken() { throw new Error('broken section'); }
    mocks.getPluginHooks.mockReturnValue([
      { pluginId: 'pluradash', handler: (context) => ({ ...context, sections: [
        { id: 'good', title: 'Good', component: Good },
        { id: 'good', title: 'Duplicate', component: Good },
        { id: 'broken', title: 'Broken', component: Broken },
        { id: 'hidden', title: 'Hidden', component: Good, requiredCapability: 'deploy' },
        { id: 'role-hidden', title: 'Role Hidden', component: RoleGood, requiredRole: 'admin' },
        { id: 'role-visible', title: 'Role Visible', component: RoleGood, requiredRole: 'user' },
      ] }) },
    ]);
    render(<ProjectSections project={{ ...project, capabilities: { ...capabilities, deploy: false } }} capabilities={{ ...capabilities, deploy: false }} refresh={async () => {}} />);
    expect(await screen.findByText('Plugin-Bereich')).toBeInTheDocument();
    expect(screen.getAllByText('Plugin-Bereich')).toHaveLength(1);
    expect(await screen.findByRole('alert')).toHaveTextContent('Dieser Bereich konnte nicht geladen werden.');
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
    expect(screen.queryByText('Role Hidden')).not.toBeInTheDocument();
    expect(screen.getByText('Role Visible')).toBeInTheDocument();
  });

  it('reloads contributions when project content changes but its ID stays stable', async () => {
    function Good() { return <div>Plugin-Bereich</div>; }
    const handler = vi.fn((context) => ({
      ...context,
      sections: [{ id: 'project-name', title: context.project.name, component: Good }],
    }));
    mocks.getPluginHooks.mockReturnValue([{ pluginId: 'pluradash', handler }]);
    const refresh = vi.fn(async () => {});
    const { rerender } = render(
      <ProjectSections project={project} capabilities={capabilities} refresh={refresh} />,
    );
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(handler).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectSections project={{ ...project }} capabilities={{ ...capabilities }} refresh={refresh} />,
    );
    expect(handler).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectSections
        project={{ ...project, name: 'Portal', updatedAt: '2026-12-28T09:00:00.000Z' }}
        capabilities={capabilities}
        refresh={refresh}
      />,
    );
    expect(await screen.findByText('Portal')).toBeInTheDocument();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1][0].project.name).toBe('Portal');
  });
});

describe('ProjectDetail', () => {
  it('verifies a binding through the project-scoped action', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/projects/project-1']}>
        <Routes><Route path="/projects/:projectId" element={<ProjectDetail />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('APP_DB')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Prüfen' }));
    await waitFor(() => expect(mocks.verifyProjectBinding).toHaveBeenCalledWith('project-1', 'binding-1'));
  });
});

describe('Project resource links', () => {
  it('links project cards to apps and deploy-target management', async () => {
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Apps & Deploy-Ziele/ })).toHaveAttribute('href', '/projects/project-1#apps');
  });
});
