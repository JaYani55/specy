import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ProjectControlCenterPanel from '@/components/projects/ProjectControlCenterPanel';
import type { ProjectControlCenterDto, ProjectRepositoryArchiveMetadata } from '@/services/controlCenterService';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';

function dto(): ProjectControlCenterDto {
  return {
    protocolVersion: 1,
    project: {
      id: PROJECT_ID,
      tenantId: '22222222-2222-4222-8222-222222222222',
      slug: 'alpha',
      name: 'Alpha',
      status: 'active',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      capabilities: { read: true, write: false, resourcesRead: true, resourcesManage: false, deploy: false, admin: false, contentManage: true },
    },
    accessMode: 'restricted',
    effectiveCapabilities: { read: true, write: false, resourcesRead: true, resourcesManage: false, deploy: false, admin: false, contentManage: true, accessMode: 'restricted' },
    contentScope: {
      schemas: [{ id: 'schema-1' }, { id: 'schema-2' }],
      collections: [{ id: 'page-1' }],
      objects: [],
      sharedReferences: [{ id: 'shared-1' }],
      truncated: true,
    },
    resources: { bindings: [{ id: 'binding-1' }], deployTargets: [{ id: 'target-1' }, { id: 'target-2' }], providerResources: [] },
    repository: { protocolVersion: 1, versions: { 'schema:blog': 3 } },
    compile: { activeTarget: null, status: 'not-compiled' },
  } as unknown as ProjectControlCenterDto;
}

function archive(): ProjectRepositoryArchiveMetadata {
  return {
    fileCount: 7,
    compressedBytes: 1024,
    expiresAt: '2026-12-31T00:00:00.000Z',
  };
}

describe('ProjectControlCenterPanel', () => {
  it('requires live-content opt-in and forwards App archive creation', () => {
    const onCreateArchive = vi.fn();
    const { rerender } = render(
      <ProjectControlCenterPanel controlCenter={dto()} archive={null} busy={false} onCreateArchive={onCreateArchive} />,
    );

    expect(screen.getByText('Projekt-Control-Center')).toBeTruthy();
    expect(screen.getByText('Eingeschränkt')).toBeTruthy();
    expect(screen.getByText(/Inhalte verwalten/).parentElement?.textContent).toContain('Erlaubt');
    expect(screen.getByText(/Bereitstellen/).parentElement?.textContent).toContain('Nicht erlaubt');
    expect(screen.getByText('Weitere Inhalte sind nicht in dieser Übersicht enthalten.')).toBeTruthy();

    const button = screen.getByRole('button', { name: 'Archiv herunterladen' });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Collections und Objects einschließen'));
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(onCreateArchive).toHaveBeenCalledWith({ includeLiveContent: true });

    rerender(
      <ProjectControlCenterPanel controlCenter={dto()} archive={archive()} busy={false} onCreateArchive={onCreateArchive} />,
    );
    expect(screen.getByText(/Gültig bis/)).toBeTruthy();
    expect(screen.getByText(/7 Dateien/)).toBeTruthy();
  });

  it('shows a safe error when Control Center is unavailable', () => {
    render(<ProjectControlCenterPanel controlCenter={null} archive={null} busy={false} error="Nicht autorisiert" onCreateArchive={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Nicht autorisiert');
  });

  it('keeps the panel behind the ProjectDetail lazy boundary', async () => {
    // Wiring contract: the Control Center must not be added to the eager page graph.
    const source = await import('node:fs/promises').then(({ readFile }) => readFile(resolve(process.cwd(), 'src/pages/ProjectDetail.tsx'), 'utf8'));
    expect(source).toContain("lazy(() => import('@/components/projects/ProjectControlCenterPanel'))");
    expect(source).toContain('<Suspense');
    expect(source).toContain('createProjectRepositoryArchive');
    expect(source).not.toContain('createProjectRepositorySnapshot');
  });
});
