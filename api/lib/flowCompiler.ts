/**
 * Core Flow Compiler — validates and compiles Specy Flow definitions into
 * Cloudflare Workflow modules for the customer Worker.
 *
 * Part of the Flows feature (specs/plans/flows-customer-workflows.md).
 * Core-owned, provider-neutral: the compiled output is a standard Worker module
 * that any deploy-path provider can upload. The pluracon-workers provider
 * attaches the `workflows` binding during version upload (provider-owned).
 *
 * Design decisions implemented here (see plan §12):
 *  - D1: single event type `specy-flow-decision`, charset letters/digits/-/_ only
 *  - D2: definition-digest-pinned instance IDs
 *  - D3: deterministic child IDs + compile-time cycle detection for cross-flow triggers
 *  - Deterministic step IDs enforced (CF step-name cache keys)
 */

import {
  assertValidEventType,
  assertValidFlowId,
  assertValidStepId,
  detectTriggerCycles,
  EVENT_TYPE_CHARSET,
  FLOW_DECISION_EVENT_TYPE,
  FLOW_ID_PATTERN,
  MAX_FLOWS_PER_PROJECT,
  MAX_STEPS_PER_FLOW,
  parseWorkflowDuration,
  STEP_ID_PATTERN,
  validateFlowDefinition,
  SpecyFlowValidationError,
  type FlowDefinition,
  type FlowStepDefinition,
  type CompiledFlowRegistry,
} from '../../packages/flows/index.ts';
import { canonicalJson, sha256Hex, BindingValidationError } from './bindingValidation.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface FlowCompilerInput {
  /** Raw flow definitions parsed from producer source files. */
  flows: FlowDefinition[];
  /** Project ID (for scoping/validation). */
  projectId: string;
  /** Tenant ID (for scoping/validation). */
  tenantId: string;
  /**
   * Runtime configuration for the generated workflow module.
   * Embedded in the compiled registry so the customer Worker can create
   * edge-runtime D1/R2 bindings without additional configuration.
   *
   * When omitted, D1-accessing steps fail at runtime with
   * 'runtime_config_missing'. HTTP-only flows work without this config.
   */
  runtimeConfig?: FlowRuntimeConfig;
}

/**
 * Runtime configuration embedded in the compiled flow registry.
 * Matches the configuration used by the generated binding adapters
 * (e.g. .specy/generated/bindings/APP_DB.ts).
 */
export interface FlowRuntimeConfig {
  /** Supabase Auth issuer URL (e.g. https://<project>.supabase.co/auth/v1). */
  expectedIssuer: string;
  /** JWKS endpoint URL for ES256 token verification. */
  jwksUrl: string;
  /** Specy Core API origin (for optional catalog/quota callbacks). */
  specyApiOrigin?: string;
}

export interface CompiledFlowArtifacts {
  /** Generated Worker module: the SpecyFlowWorkflow class + embedded registry. */
  workflowModule: string;
  /** Generated runtime registry (JSON) written to .specy/generated/flows-registry.json. */
  registryJson: string;
  /** Topology manifest for the Flows UI (nodes/edges per flow). */
  topologyJson: string;
  /** Per-flow definition digests (sha256 of canonical definition). */
  digests: Record<string, string>;
  /** Combined digest of all flows (for Receipt v3 buildArtifactHashes). */
  combinedDigest: string;
  /** Compiler-owned paths written by the CLI. */
  compilerOwnedPaths: string[];
  /** package.json dependency patch. */
  packageJsonPatch: { dependencies: Record<string, string> };
}

export interface FlowTopologyNode {
  id: string;
  flowId: string;
  kind: 'trigger' | 'step' | 'confirm' | 'terminal';
  label: string;
  stepKind?: string;
  position: { x: number; y: number };
}

export interface FlowTopologyEdge {
  id: string;
  flowId: string;
  source: string;
  target: string;
  label?: string;
  kind: 'default' | 'confirm' | 'deny' | 'timeout';
}

export interface FlowTopology {
  version: 1;
  flows: Record<string, {
    nodes: FlowTopologyNode[];
    edges: FlowTopologyEdge[];
  }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

export const FLOWS_REGISTRY_PATH = '.specy/generated/flows-registry.json';
export const FLOWS_WORKFLOW_MODULE_PATH = '.specy/generated/specy-flows-workflow.ts';
export const FLOWS_TOPOLOGY_PATH = '.specy/generated/flows-topology.json';
export const FLOWS_PACKAGE_NAME = '@specy/flows';
export const FLOWS_PACKAGE_VERSION = '0.1.0';

// ─────────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────────

export function validateFlowsInput(input: FlowCompilerInput): void {
  if (!input.projectId || !input.tenantId) {
    throw new BindingValidationError('projectId und tenantId sind erforderlich.', 422, 'missing_scope');
  }
  if (input.flows.length > MAX_FLOWS_PER_PROJECT) {
    throw new BindingValidationError(
      `Zu viele Flows: ${input.flows.length}. Maximum: ${MAX_FLOWS_PER_PROJECT}.`,
      422,
      'too_many_flows',
    );
  }

  const seenFlowIds = new Set<string>();
  for (const flow of input.flows) {
    try {
      validateFlowDefinition(flow);
    } catch (err) {
      if (err instanceof SpecyFlowValidationError) {
        throw new BindingValidationError(err.message, 422, err.code);
      }
      throw err;
    }
    if (seenFlowIds.has(flow.id)) {
      throw new BindingValidationError(
        `Doppelte Flow-ID '${flow.id}'.`,
        422,
        'duplicate_flow_id',
      );
    }
    seenFlowIds.add(flow.id);
  }

  // D3: compile-time cycle detection on the static trigger graph
  const cycles = detectTriggerCycles(input.flows);
  if (cycles.length > 0) {
    const cycleStr = cycles.map((c) => c.join(' → ')).join('; ');
    throw new BindingValidationError(
      `Zyklus in Flow-Triggern erkannt: ${cycleStr}`,
      422,
      'trigger_cycle',
    );
  }

  // Cross-reference: all trigger targets must exist
  const flowIds = new Set(input.flows.map((f) => f.id));
  for (const flow of input.flows) {
    for (const step of flow.steps) {
      if (step.kind === 'specy.flows.trigger') {
        const target = step.config.flowId as string;
        if (target && !flowIds.has(target)) {
          throw new BindingValidationError(
            `Flow '${flow.id}' triggert unbekannten Flow '${target}'.`,
            422,
            'unknown_trigger_target',
          );
        }
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Digest computation (D2 — definition-digest pinning)
// ─────────────────────────────────────────────────────────────────────────────

export async function computeFlowDigest(flow: FlowDefinition): Promise<string> {
  return sha256Hex(canonicalJson(flow));
}

export async function computeCombinedDigest(digests: Record<string, string>): Promise<string> {
  const sorted = Object.keys(digests).sort().map((k) => `${k}:${digests[k]}`);
  return sha256Hex(sorted.join('\n'));
}

// ─────────────────────────────────────────────────────────────────────────────
// Topology generation (for the Flows UI — horizontal layout)
// ─────────────────────────────────────────────────────────────────────────────

const NODE_WIDTH = 220;
const NODE_HEIGHT = 80;
const H_GAP = 120;
const V_GAP = 60;

export function buildFlowTopology(flows: FlowDefinition[]): FlowTopology {
  const result: FlowTopology = { version: 1, flows: {} };

  for (const flow of flows) {
    const nodes: FlowTopologyNode[] = [];
    const edges: FlowTopologyEdge[] = [];

    // Trigger node (leftmost)
    nodes.push({
      id: `${flow.id}--trigger`,
      flowId: flow.id,
      kind: 'trigger',
      label: flow.trigger.kind === 'webhook'
        ? `Webhook: ${flow.trigger.topic ?? 'unknown'}`
        : flow.trigger.kind === 'schedule'
          ? `Cron: ${flow.trigger.topic ?? 'unknown'}`
          : 'Manuell',
      position: { x: 0, y: 0 },
    });

    // Step nodes (horizontal progression)
    let prevNodeId = `${flow.id}--trigger`;
    for (let i = 0; i < flow.steps.length; i++) {
      const step = flow.steps[i];
      const nodeId = `${flow.id}--${step.id}`;
      const isConfirm = step.kind === 'specy.confirm';
      nodes.push({
        id: nodeId,
        flowId: flow.id,
        kind: isConfirm ? 'confirm' : 'step',
        label: step.title ?? step.id,
        stepKind: step.kind,
        position: { x: (i + 1) * (NODE_WIDTH + H_GAP), y: 0 },
      });
      edges.push({
        id: `${flow.id}--edge-${i}`,
        flowId: flow.id,
        source: prevNodeId,
        target: nodeId,
        kind: 'default',
      });
      prevNodeId = nodeId;

      // Confirm steps get deny/timeout branch edges
      if (isConfirm) {
        const denyNodeId = `${flow.id}--${step.id}--deny`;
        nodes.push({
          id: denyNodeId,
          flowId: flow.id,
          kind: 'terminal',
          label: 'Abgelehnt',
          position: { x: (i + 1) * (NODE_WIDTH + H_GAP), y: V_GAP + NODE_HEIGHT },
        });
        edges.push({
          id: `${flow.id}--edge-${i}-deny`,
          flowId: flow.id,
          source: nodeId,
          target: denyNodeId,
          label: 'Deny',
          kind: 'deny',
        });

        const config = step.config as Record<string, unknown>;
        if (config.onTimeout === 'deny') {
          edges.push({
            id: `${flow.id}--edge-${i}-timeout`,
            flowId: flow.id,
            source: nodeId,
            target: denyNodeId,
            label: 'Timeout',
            kind: 'timeout',
          });
        }
      }
    }

    // Terminal node (rightmost)
    const terminalId = `${flow.id}--terminal`;
    nodes.push({
      id: terminalId,
      flowId: flow.id,
      kind: 'terminal',
      label: 'Abgeschlossen',
      position: { x: (flow.steps.length + 1) * (NODE_WIDTH + H_GAP), y: 0 },
    });
    edges.push({
      id: `${flow.id}--edge-final`,
      flowId: flow.id,
      source: prevNodeId,
      target: terminalId,
      kind: 'default',
    });

    result.flows[flow.id] = { nodes, edges };
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Workflow module code generation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generates the SpecyFlowWorkflow class source code.
 *
 * The class is a stable interpreter shell: it reads the flow definition from the
 * embedded registry (keyed by definition digest from instance params) and executes
 * each step via the CF WorkflowStep API. The class code only changes when the
 * interpreter logic changes — flow definition changes are data changes.
 */
export function generateWorkflowModule(registry: CompiledFlowRegistry): string {
  const registryJson = JSON.stringify(registry, null, 2);
  const hasRuntimeConfig = !!registry.runtimeConfig;

  return `/**
 * AUTO-GENERATED by Specy Core Flow Compiler. DO NOT EDIT.
 * Regenerate via \`specy compile\` — manual changes break the receipt hash.
 *
 * SpecyFlowWorkflow — stable interpreter shell for Specy Flows.
 * Flow definitions are embedded below as data; the class dispatches on the
 * definition digest carried in the instance params (D2: version-skew pinning).
 *
 * D1/R2 access uses @specy/edge-runtime with the runtime config embedded
 * in REGISTRY.runtimeConfig (tenant/project pins, issuer, JWKS URL).
 * The caller's ES256 JWT is passed in instance params as \`__customerToken\`.
 * It is verified once at workflow start; the extracted identity is used
 * for all subsequent D1/R2 calls (tenant/project pins checked per-call).
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import {
  FLOW_DECISION_EVENT_TYPE,
  SpecyFlowError,
  SpecyFlowTimeoutError,
  SpecyFlowDeniedError,
  buildChildInstanceId,
  parseWorkflowDuration,
  type FlowDefinition,
  type FlowStepDefinition,
  type FlowInstanceParams,
  type FlowDecisionPayload,
  type CompiledFlowRegistry,
  type FlowIdentity,
} from '@specy/flows';
${hasRuntimeConfig ? [
  "import {",
  "  createSpecyD1Binding,",
  "  SpecyAuthenticator,",
  "  SpecyAuthError,",
  "  type SpecyD1Binding,",
  "  type SpecyIdentity,",
  "} from '@specy/edge-runtime';",
].join('\n') : ''}

const REGISTRY: CompiledFlowRegistry = ${registryJson};

interface SpecyFlowsEnv {
  SPECY_FLOWS: Workflow;
  APP_DB?: unknown;
  PROJECT_FILES?: unknown;
  [key: string]: unknown;
}

export class SpecyFlowWorkflow extends WorkflowEntrypoint<SpecyFlowsEnv, FlowInstanceParams> {
  ${hasRuntimeConfig ? `
  private _d1Binding: SpecyD1Binding | null = null;
  private _identity: SpecyIdentity | null = null;

  /**
   * Returns the edge-runtime D1 binding, created lazily from env.APP_DB
   * using the runtime config embedded in the registry.
   */
  private getD1Binding(): SpecyD1Binding {
    if (this._d1Binding) return this._d1Binding;
    const rc = REGISTRY.runtimeConfig;
    if (!rc) {
      throw new SpecyFlowError(
        'Runtime-Konfiguration fehlt in der Flow-Registry. Bitte neu kompilieren.',
        'runtime_config_missing',
        500,
      );
    }
    if (!this.env.APP_DB) {
      throw new SpecyFlowError(
        'APP_DB Binding fehlt. Bitte Projekt-Bindings prüfen.',
        'd1_binding_missing',
        500,
      );
    }
    this._d1Binding = createSpecyD1Binding(this.env.APP_DB, {
      expectedTenantId: rc.tenantId,
      expectedProjectId: rc.projectId,
      expectedIssuer: rc.expectedIssuer,
      jwksUrl: rc.jwksUrl,
      specyApiOrigin: rc.specyApiOrigin,
    });
    return this._d1Binding;
  }

  /**
   * Resolves the caller identity for D1/R2 access.
   *
   * The ES256 customer-app JWT is passed in instance params as __customerToken
   * (set by the trigger mechanism: CLI, dashboard, or webhook caller).
   * It is verified once using the edge-runtime authenticator; the extracted
   * identity is cached and used for all subsequent D1/R2 calls.
   *
   * Tenant/project pins are checked by the binding on every call.
   * JWT expiry is checked once at verification time — for long-running
   * workflows, the trigger should use a token with sufficient lease.
   */
  private async getIdentity(params: FlowInstanceParams): Promise<SpecyIdentity> {
    if (this._identity) return this._identity;
    const rc = REGISTRY.runtimeConfig;
    if (!rc) {
      throw new SpecyFlowError(
        'Runtime-Konfiguration fehlt. D1-Zugriff nicht möglich.',
        'runtime_config_missing',
        500,
      );
    }
    const token = (params as Record<string, unknown>).__customerToken;
    if (!token || typeof token !== 'string') {
      throw new SpecyFlowError(
        'Kein Customer-Token in den Instanz-Parametern (__customerToken). ' +
        'Der Flow-Trigger muss ein ES256 JWT mitgeben.',
        'customer_token_missing',
        401,
      );
    }
    const authenticator = new SpecyAuthenticator({
      expectedTenantId: rc.tenantId,
      expectedIssuer: rc.expectedIssuer,
      jwksUrl: rc.jwksUrl,
    });
    // Create a synthetic request — authenticate() only reads the Authorization header
    const syntheticRequest = new Request('https://flows.internal/', {
      headers: { Authorization: \`Bearer \${token}\` },
    });
    this._identity = await authenticator.authenticate(syntheticRequest);
    return this._identity;
  }
  ` : ''}

  async run(event: WorkflowEvent<FlowInstanceParams>, step: WorkflowStep): Promise<void> {
    const params = event.payload;
    const flow = REGISTRY.flows[params.flowId];
    if (!flow) {
      throw new SpecyFlowError(
        \`Flow '\${params.flowId}' nicht in Registry gefunden.\`,
        'flow_not_found',
        404,
      );
    }

    // D2: verify the instance's definition digest matches the embedded definition
    const expectedDigest = REGISTRY.digests[params.flowId];
    if (expectedDigest && params.definitionDigest !== expectedDigest) {
      throw new SpecyFlowError(
        \`Definition-Digest-Mismatch für Flow '\${params.flowId}': Instanz pinnt '\${params.definitionDigest}', Registry hat '\${expectedDigest}'. Instanz basiert auf einer älteren Flow-Version.\`,
        'stale_definition',
        409,
      );
    }

    for (const stepDef of flow.steps) {
      await this.executeStep(event, step, flow, stepDef, params);
    }
  }

  private async executeStep(
    event: WorkflowEvent<FlowInstanceParams>,
    step: WorkflowStep,
    flow: FlowDefinition,
    stepDef: FlowStepDefinition,
    params: FlowInstanceParams,
  ): Promise<void> {
    const stepName = \`\${flow.id}--\${stepDef.id}\`;

    switch (stepDef.kind) {
      case 'specy.confirm':
        return this.executeConfirmStep(step, stepName, stepDef, params, flow, event.instanceId);
      case 'specy.flows.trigger':
        return this.executeTriggerStep(step, stepName, stepDef, params, event.instanceId);
      case 'specy.http':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const url = this.resolveTemplate(config.url as string, params);
          const fetchFn = this.env.fetchFn ?? globalThis.fetch.bind(globalThis);
          const response = await fetchFn(url, {
            method: (config.method as string) ?? 'GET',
            headers: (config.headers as Record<string, string>) ?? {},
            body: config.body ? JSON.stringify(this.resolveTemplate(config.body, params)) : undefined,
          });
          if (!response.ok) {
            throw new SpecyFlowError(\`HTTP \${response.status} von \${url}\`, 'http_error', 502);
          }
          const ct = response.headers.get('content-type') ?? '';
          return ct.includes('application/json') ? response.json() : response.text();
        });
${hasRuntimeConfig ? `      case 'specy.objects.read':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const objectType = this.resolveTemplate(config.objectType as string, params);
          const objectId = this.resolveTemplate(config.objectId as string, params);
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.getObject(identity, objectType, objectId);
        });
      case 'specy.objects.list':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const objectType = this.resolveTemplate(config.objectType as string, params);
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.listObjects(identity, objectType, config.options as Record<string, unknown> | undefined);
        });
      case 'specy.schemas.list':
        return step.do(stepName, async () => {
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.listPages(identity, { kind: 'schema' });
        });
      case 'specy.schemas.get':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const schemaId = this.resolveTemplate(config.schemaId as string, params);
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.getPage(identity, schemaId);
        });
      case 'specy.forms.read':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const formId = this.resolveTemplate(config.formId as string, params);
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.getObject(identity, 'form', formId);
        });
      case 'specy.products.read':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const productId = this.resolveTemplate(config.productId as string, params);
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.getObject(identity, 'product', productId);
        });
      case 'specy.products.list':
        return step.do(stepName, async () => {
          const config = stepDef.config;
          const binding = this.getD1Binding();
          const identity = await this.getIdentity(params);
          return binding.listObjects(identity, 'product', config.options as Record<string, unknown> | undefined);
        });
` : `      case 'specy.objects.read':
      case 'specy.objects.list':
      case 'specy.schemas.list':
      case 'specy.schemas.get':
      case 'specy.forms.read':
      case 'specy.products.read':
      case 'specy.products.list':
        return step.do(stepName, async () => {
          throw new SpecyFlowError(
            'D1-Zugriff benötigt Runtime-Konfiguration. Bitte mit specy compile neu kompilieren.',
            'runtime_config_missing',
            500,
          );
        });
`}
      default:
        return step.do(stepName, async () => {
          return { kind: stepDef.kind, config: stepDef.config, status: 'executed' };
        });
    }
  }

  private async executeConfirmStep(
    step: WorkflowStep,
    stepName: string,
    stepDef: FlowStepDefinition,
    params: FlowInstanceParams,
    flow: FlowDefinition,
    cfInstanceId: string,
  ): Promise<void> {
    const config = stepDef.config as unknown as {
      title: string;
      description?: string;
      roles: string[];
      timeout: string;
      onTimeout: 'fail' | 'deny' | 'extend';
      maxExtensions?: number;
    };

    // Register the pending confirmation with the PluraDash confirmation API.
    // The confirmationId is deterministic: <instanceId>--<stepId>
    const confirmationId = \`\${stepName}\`;

    // (Re-)registers the pending confirmation with the PluraDash confirmation
    // API. Each call gets a unique, deterministic step name (cache key) so
    // extension re-arms actually re-execute. The API upserts on confirmation_id
    // and refreshes expires_at, keeping the dashboard expiry in sync with the
    // re-arm loop.
    const registerConfirmation = async (suffix: string): Promise<void> => {
      await step.do(\`\${stepName}--register\${suffix}\`, async () => {
        const origin = (this.env as Record<string, unknown>).SPECY_CONFIRMATION_API_ORIGIN as string;
        if (!origin) {
          throw new SpecyFlowError(
            'SPECY_CONFIRMATION_API_ORIGIN ist nicht konfiguriert.',
            'confirmation_api_missing',
            500,
          );
        }
        const response = await fetch(\`\${origin}/api/plugin/pluradash/flows/confirmations\`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // The customer-app JWT is forwarded from the instance params (set at trigger time)
            'authorization': \`Bearer \${(params as Record<string, unknown>).__customerToken ?? ''}\`,
          },
          body: JSON.stringify({
            flowId: params.flowId,
            // The actual Cloudflare Workflow instance ID (UUID) — required by the
            // decision endpoint to send events via CF REST API.
            instanceId: cfInstanceId,
            // The step name is kept separately for display/correlation
            stepName,
            stepId: stepDef.id,
            confirmationId,
            title: config.title,
            description: config.description,
            roles: config.roles,
            timeout: config.timeout,
            // Self-registration data: tenant/project/topology for when
            // flow_definitions is not yet populated by the deploy hook
            tenantId: REGISTRY.runtimeConfig?.tenantId,
            projectId: REGISTRY.runtimeConfig?.projectId,
            definitionDigest: params.definitionDigest,
            topology: REGISTRY.topologies?.[params.flowId],
            flowTitle: flow.title,
            flowDescription: flow.description,
            triggerKind: flow.trigger.kind,
            triggerTopic: flow.trigger.topic,
            stepCount: flow.steps.length,
          }),
        });
        if (!response.ok) {
          throw new SpecyFlowError(
            \`Confirm-Registrierung fehlgeschlagen: HTTP \${response.status}\`,
            'confirmation_registration_failed',
            502,
          );
        }
        return { registered: true, confirmationId };
      });
    };
    await registerConfirmation('');

    // Wait for the decision event. Timeout throws — handled per onTimeout mode.
    // onTimeout='extend' re-arms the wait: on timeout the confirmation row is
    // re-registered (expires_at refreshed) and waitForEvent is called again
    // with a unique event-step name. Each individual wait stays bounded by
    // config.timeout (≤ 7 days profile cap); the loop makes the wait
    // effectively open-ended. When extensions are exhausted the step fails.
    if (config.onTimeout === 'extend') {
      const maxExtensions = config.maxExtensions ?? 0;
      for (let extension = 0; extension <= maxExtensions; extension++) {
        try {
          const event = await step.waitForEvent<FlowDecisionPayload>(
            extension === 0 ? \`\${stepName}--wait\` : \`\${stepName}--wait--ext-\${extension}\`,
            {
              type: FLOW_DECISION_EVENT_TYPE,
              timeout: config.timeout,
            },
          );

          const payload = event.payload as FlowDecisionPayload;
          if (payload.decision === 'deny') {
            throw new SpecyFlowDeniedError(
              \`Flow '\${params.flowId}' wurde bei Step '\${stepDef.id}' abgelehnt.\`,
              payload,
            );
          }
          // confirm → continue to next step
          return;
        } catch (err) {
          if (err instanceof SpecyFlowDeniedError) throw err;
          // Timeout — re-arm while extensions remain.
          if (extension < maxExtensions) {
            await registerConfirmation(\`--ext-\${extension + 1}\`);
            continue;
          }
        }
      }
      throw new SpecyFlowTimeoutError(
        \`Confirm-Step '\${stepDef.id}' Timeout nach \${config.timeout} (\${maxExtensions} Verlängerungen erschöpft).\`,
      );
    }

    // onTimeout='fail' | 'deny' — single bounded wait.
    try {
      const event = await step.waitForEvent<FlowDecisionPayload>(
        \`\${stepName}--wait\`,
        {
          type: FLOW_DECISION_EVENT_TYPE,
          timeout: config.timeout,
        },
      );

      const payload = event.payload as FlowDecisionPayload;
      if (payload.decision === 'deny') {
        throw new SpecyFlowDeniedError(
          \`Flow '\${params.flowId}' wurde bei Step '\${stepDef.id}' abgelehnt.\`,
          payload,
        );
      }
      // confirm → continue to next step
      return;
    } catch (err) {
      if (err instanceof SpecyFlowDeniedError) throw err;
      // Timeout or other waitForEvent error
      if (config.onTimeout === 'deny') {
        throw new SpecyFlowDeniedError(
          \`Confirm-Step '\${stepDef.id}' Timeout — als Deny gewertet (onTimeout=deny).\`,
          { decision: 'deny', userId: 'system', decidedAt: new Date().toISOString(), confirmationId },
        );
      }
      throw new SpecyFlowTimeoutError(
        \`Confirm-Step '\${stepDef.id}' Timeout nach \${config.timeout}.\`,
      );
    }
  }

  private async executeTriggerStep(
    step: WorkflowStep,
    stepName: string,
    stepDef: FlowStepDefinition,
    params: FlowInstanceParams,
    parentInstanceId: string,
  ): Promise<void> {
    const config = stepDef.config;
    const childFlowId = config.flowId as string;
    // D3: deterministic child instance ID
    const childInstanceId = buildChildInstanceId(parentInstanceId, stepDef.id, childFlowId);
    const childDigest = REGISTRY.digests[childFlowId] ?? '';

    await step.do(stepName, async () => {
      const childParams: FlowInstanceParams = {
        flowId: childFlowId,
        definitionDigest: childDigest,
        trigger: { kind: 'manual', payload: this.resolveTemplate(config.params ?? {}, params) as Record<string, unknown> },
      };
      await this.env.SPECY_FLOWS.create({
        id: childInstanceId,
        params: childParams,
      });
      return { triggered: childFlowId, instanceId: childInstanceId };
    });
  }

  /**
   * Resolves \${params.path} template placeholders in config values.
   * Only reads from instance params — never from non-deterministic sources.
   */
  private resolveTemplate(value: unknown, params: FlowInstanceParams): unknown {
    if (typeof value === 'string') {
      return value.replace(/\\$\\{params\\.([^}]+)\\}/g, (_, path) => {
        const keys = path.split('.');
        let current: unknown = params;
        for (const key of keys) {
          if (current && typeof current === 'object') {
            current = (current as Record<string, unknown>)[key];
          } else {
            return '';
          }
        }
        return String(current ?? '');
      });
    }
    if (Array.isArray(value)) {
      return value.map((v) => this.resolveTemplate(v, params));
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        result[k] = this.resolveTemplate(v, params);
      }
      return result;
    }
    return value;
  }
}
`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main compile entry point
// ─────────────────────────────────────────────────────────────────────────────

export async function compileFlows(input: FlowCompilerInput): Promise<CompiledFlowArtifacts> {
  validateFlowsInput(input);

  // Compute per-flow digests (D2)
  const digests: Record<string, string> = {};
  for (const flow of input.flows) {
    digests[flow.id] = await computeFlowDigest(flow);
  }
  const combinedDigest = await computeCombinedDigest(digests);

  // Generate topology first (needed for registry embedding)
  const topology = buildFlowTopology(input.flows);

  // Build the registry with embedded runtime config + topologies
  const registry: CompiledFlowRegistry = {
    version: 1,
    flows: Object.fromEntries(input.flows.map((f) => [f.id, f])),
    digests,
    ...(input.runtimeConfig ? {
      runtimeConfig: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        expectedIssuer: input.runtimeConfig.expectedIssuer,
        jwksUrl: input.runtimeConfig.jwksUrl,
        specyApiOrigin: input.runtimeConfig.specyApiOrigin,
      },
    } : {}),
    // Embed topologies so the flow runtime can self-register complete definitions
    topologies: Object.fromEntries(
      Object.entries(topology.flows).map(([flowId, t]) => [
        flowId,
        {
          nodes: t.nodes as unknown as Array<Record<string, unknown>>,
          edges: t.edges as unknown as Array<Record<string, unknown>>,
        },
      ]),
    ),
  };

  // Generate artifacts
  const workflowModule = generateWorkflowModule(registry);
  const registryJson = `${JSON.stringify(registry, null, 2)}\n`;
  const topologyJson = `${JSON.stringify(topology, null, 2)}\n`;

  return {
    workflowModule,
    registryJson,
    topologyJson,
    digests,
    combinedDigest,
    compilerOwnedPaths: [
      FLOWS_REGISTRY_PATH,
      FLOWS_WORKFLOW_MODULE_PATH,
      FLOWS_TOPOLOGY_PATH,
    ],
    packageJsonPatch: {
      dependencies: {
        [FLOWS_PACKAGE_NAME]: FLOWS_PACKAGE_VERSION,
      },
    },
  };
}
