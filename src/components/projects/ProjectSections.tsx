import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { PROJECTS_SECTIONS_HOOK } from '@/lib/coreHookTargets';
import { getPluginHooks } from '@/plugins/loader';
import { hasRoleOrAbove } from '@/plugins/roleHierarchy';
import type {
  ProjectSectionDescriptor,
  ProjectsSectionsHookContext,
  ProjectSectionProps,
} from '@/types/project';

const MAX_SECTIONS = 12;

class SectionErrorBoundary extends React.Component<
  { children: React.ReactNode; title: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    console.error(`[Projects] Section '${this.props.title}' failed:`, error);
  }
  render() {
    if (this.state.failed) {
      return (
        <div role="alert" className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="h-4 w-4" />
          Dieser Bereich konnte nicht geladen werden.
        </div>
      );
    }
    return this.props.children;
  }
}

export function ProjectSections(props: ProjectSectionProps) {
  const { user } = useAuth();
  const [sections, setSections] = useState<ProjectSectionDescriptor[]>([]);
  // Content key (not object identity) drives reloads, so inline-literal callers can
  // never cause an effect loop. Latest values reach the effect through a ref.
  const sourceKey = JSON.stringify([
    props.project,
    props.capabilities,
    user?.id,
    user?.roles ?? [],
    user?.claims ?? null,
  ]);
  const latest = useRef({ project: props.project, capabilities: props.capabilities, roles: user?.roles, claims: user?.claims });
  latest.current = { project: props.project, capabilities: props.capabilities, roles: user?.roles, claims: user?.claims };

  useEffect(() => {
    let cancelled = false;
    const { project, capabilities, roles, claims } = latest.current;
    const load = async () => {
      const contributions = getPluginHooks(PROJECTS_SECTIONS_HOOK, roles ?? [], claims ?? null);
      const descriptors: ProjectSectionDescriptor[] = [];
      for (const hook of contributions) {
        const context: ProjectsSectionsHookContext = {
          project,
          capabilities,
          sections: [],
        };
        try {
          const result = await hook.handler(context) as ProjectsSectionsHookContext | ProjectSectionDescriptor[] | void;
          const contributed = Array.isArray(result)
            ? result
            : result && Array.isArray(result.sections) ? result.sections : context.sections;
          for (const section of contributed.slice(0, MAX_SECTIONS)) {
            if (!section || typeof section.id !== 'string' || typeof section.title !== 'string' || !section.component) continue;
            descriptors.push({ ...section, pluginId: hook.pluginId ?? 'unknown' });
          }
        } catch (error) {
          console.error(`[Projects] Section hook '${hook.key}' failed:`, error);
        }
      }
      if (cancelled) return;
      const seen = new Set<string>();
      const unique = descriptors.filter((section) => {
        const key = `${section.pluginId}:${section.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).filter((section) => !section.requiredCapability || capabilities[section.requiredCapability])
        .filter((section) => !section.requiredRole || hasRoleOrAbove(section.requiredRole, roles))
        .sort((left, right) => (left.order ?? 100) - (right.order ?? 100) || left.title.localeCompare(right.title))
        .slice(0, MAX_SECTIONS);
      setSections(unique);
    };
    void load();
    return () => { cancelled = true; };
  }, [sourceKey, props.refresh]);

  if (sections.length === 0) return null;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {sections.map((section) => {
        const Component = section.component;
        return (
          <SectionErrorBoundary key={`${section.pluginId}:${section.id}`} title={section.title}>
            <section className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">{section.title}</h2>
              {section.description && <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{section.description}</p>}
              <div className="mt-4">
                <Component project={props.project} capabilities={props.capabilities} refresh={props.refresh} />
              </div>
            </section>
          </SectionErrorBoundary>
        );
      })}
    </div>
  );
}
