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
  ProjectContentAssignmentResult,
  ProjectContentInventoryItemDto,
  ProjectInventoryType,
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
  /** Minimum platform role or exact custom role required to render this section. */
  requiredRole?: string;
  component: ComponentType<ProjectSectionProps>;
}

export interface ProjectsSectionsHookContext {
  project: SafeProjectDto;
  capabilities: ProjectCapabilities;
  sections: ProjectSectionDescriptor[];
}
