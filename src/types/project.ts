import type { ComponentType } from 'react';
import type {
  ProjectCapabilities,
  ProjectCapability,
  SafeProjectDto,
} from '../../api/lib/projectTypes';

export type {
  ProjectCapabilities,
  ProjectCapability,
  ProjectContentCounts,
  ProjectContentTable,
  ProjectLifecycleDecision,
  ProjectResourceDescription,
  SafeProjectBindingDto,
  SafeProjectDeployTargetDto,
  SafeProjectDto,
  SafeProjectResourceSummary,
} from '../../api/lib/projectTypes';

export interface ProjectSectionProps {
  project: SafeProjectDto;
  capabilities: ProjectCapabilities;
  refresh: () => Promise<void>;
}

export interface ProjectSectionDescriptor {
  id: string;
  pluginId: string;
  title: string;
  description?: string;
  order?: number;
  requiredCapability?: ProjectCapability;
  component: ComponentType<ProjectSectionProps>;
}

export interface ProjectsSectionsHookContext {
  project: SafeProjectDto;
  capabilities: ProjectCapabilities;
  sections: ProjectSectionDescriptor[];
}
