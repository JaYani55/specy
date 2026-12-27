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
  getPluginHooks: vi.fn(),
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
}));
vi.mock('@/contexts/ActiveWorkspaceContext', () => ({
  useActiveWorkspace: () => ({
    activeTenantId: 'tenant-1',
    activeTenant: { id: 'tenant-1', name: 'Acme' },
    loading: false,
  }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'user-1', roles: ['user'], claims: {} } }),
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
  mocks.getPluginHooks.mockReturnValue([]);
  mocks.listProjects.mockResolvedValue({ rows: [project], total: 1, capabilities });
  mocks.createProject.mockResolvedValue(project);
  mocks.getProject.mockResolvedValue(detail);
  mocks.verifyProjectBinding.mockResolvedValue(binding);
});

describe('Projects page', () => {
  it('renders server capabilities and creates a project', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Website')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Projektname'), 'Portal');
    await user.type(screen.getByLabelText('Projekt-Slug'), 'portal');
    await user.click(screen.getByRole('button', { name: 'Projekt erstellen' }));
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledWith('tenant-1', { name: 'Portal', slug: 'portal' }));
  });

  it('hides creation without projects.write', async () => {
    const readOnly = { ...capabilities, write: false };
    mocks.listProjects.mockResolvedValue({ rows: [], total: 0, capabilities: readOnly });
    render(<MemoryRouter><Projects /></MemoryRouter>);
    expect(await screen.findByText('Keine Projekte gefunden.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Projektname')).not.toBeInTheDocument();
  });
});

describe('ProjectSections', () => {
  it('filters capabilities and duplicates and isolates a broken plugin section', async () => {
    function Good() { return <div>Plugin-Bereich</div>; }
    function Broken() { throw new Error('broken section'); }
    mocks.getPluginHooks.mockReturnValue([
      { pluginId: 'pluradash', handler: (context) => ({ ...context, sections: [
        { id: 'good', title: 'Good', component: Good },
        { id: 'good', title: 'Duplicate', component: Good },
        { id: 'broken', title: 'Broken', component: Broken },
        { id: 'hidden', title: 'Hidden', component: Good, requiredCapability: 'deploy' },
      ] }) },
    ]);
    render(<ProjectSections project={{ ...project, capabilities: { ...capabilities, deploy: false } }} capabilities={{ ...capabilities, deploy: false }} refresh={async () => {}} />);
    expect(await screen.findByText('Plugin-Bereich')).toBeInTheDocument();
    expect(screen.getAllByText('Plugin-Bereich')).toHaveLength(1);
    expect(await screen.findByRole('alert')).toHaveTextContent('Dieser Bereich konnte nicht geladen werden.');
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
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
