/**
 * @specy/flows — Specy Flows runtime primitives for customer Cloudflare Workers.
 *
 * Flows are code-defined, CLI-registered workflows compiled by Specy Core into
 * a Cloudflare Workflow module and deployed through the pluracon-workers path.
 *
 * This package provides:
 *  - `defineFlow` / `step` / `confirm` — the authoring primitives used in producer repos.
 *  - `specy` — the runtime primitive namespace (schemas, objects, forms, products, http).
 *  - Validation helpers shared by the Core compiler and the runtime.
 *  - `SpecyFlowWorkflow` — the stable interpreter base class compiled into the customer Worker.
 *
 * Server-side only. Never expose this package, raw D1/R2 handles, or step outputs
 * to a browser. All Specy data access goes through the ES256 customer-app JWT and
 * the project-pinned `@specy/edge-runtime` adapters.
 *
 * @version 0.1.0
 */

// ─────────────────────────────────────────────────────────────────────────────
// Constants & charset rules (verified against Cloudflare Workflows documentation)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Cloudflare `waitForEvent` event types only support letters, digits, `-`, `_`.
 * `.` and `:` are rejected with `workflow.invalid_event_type`.
 * Source: https://developers.cloudflare.com/workflows/build/events-and-parameters/
 */
export const EVENT_TYPE_CHARSET = /^[A-Za-z0-9_-]{1,100}$/;

/** The single shared event type for all flow confirmation steps. */
export const FLOW_DECISION_EVENT_TYPE = 'specy-flow-decision';

/** Maximum steps per flow definition (profile cap; CF default is 10,000). */
export const MAX_STEPS_PER_FLOW = 512;

/** Maximum flows per project (profile cap). */
export const MAX_FLOWS_PER_PROJECT = 25;

/** Maximum waitForEvent timeout (profile cap). */
export const MAX_CONFIRMATION_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Maximum onTimeout='extend' re-arm cycles per confirm step (profile cap).
 * Each re-arm re-registers the confirmation and waits again for the configured
 * per-wait timeout, so a confirm step with the 7-day cap can stay open for up
 * to 7 days × (maxExtensions + 1) ≈ one year of continuous waiting.
 */
export const MAX_CONFIRMATION_EXTENSIONS = 52;

/** Flow ID pattern: lowercase kebab-case, max 64 chars. */
export const FLOW_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** Step ID pattern: lowercase kebab-case, max 128 chars. Must be deterministic. */
export const STEP_ID_PATTERN = /^[a-z][a-z0-9-]{0,127}$/;

// ─────────────────────────────────────────────────────────────────────────────
// Error types
// ─────────────────────────────────────────────────────────────────────────────

export class SpecyFlowError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code = 'flow_error', status = 400) {
    super(message);
    this.name = 'SpecyFlowError';
    this.code = code;
    this.status = status;
  }
}

export class SpecyFlowValidationError extends SpecyFlowError {
  constructor(message: string, code = 'flow_validation') {
    super(message, code, 422);
    this.name = 'SpecyFlowValidationError';
  }
}

export class SpecyFlowTimeoutError extends SpecyFlowError {
  constructor(message: string) {
    super(message, 'flow_timeout', 408);
    this.name = 'SpecyFlowTimeoutError';
  }
}

export class SpecyFlowDeniedError extends SpecyFlowError {
  readonly decision: FlowDecisionPayload;

  constructor(message: string, decision: FlowDecisionPayload) {
    super(message, 'flow_denied', 403);
    this.name = 'SpecyFlowDeniedError';
    this.decision = decision;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Flow definition types (declarative data — compiled by Core, interpreted at runtime)
// ─────────────────────────────────────────────────────────────────────────────

export type FlowTriggerKind = 'manual' | 'webhook' | 'schedule';

export interface FlowTrigger {
  kind: FlowTriggerKind;
  /** Webhook topic (e.g. 'order.paid') or cron expression for schedule triggers. */
  topic?: string;
}

export type FlowStepKind =
  | 'specy.objects.read'
  | 'specy.objects.list'
  | 'specy.objects.write'
  | 'specy.schemas.get'
  | 'specy.schemas.list'
  | 'specy.forms.read'
  | 'specy.forms.submit'
  | 'specy.products.read'
  | 'specy.products.list'
  | 'specy.http'
  | 'specy.confirm'
  | 'specy.flows.trigger'
  | 'custom';

export interface FlowStepDefinition {
  /** Deterministic step ID — acts as the CF step-name cache key. */
  id: string;
  kind: FlowStepKind;
  /** Human-readable title shown in the Flows UI. */
  title?: string;
  /** Step configuration (primitive-specific). Must be JSON-serializable. */
  config: Record<string, unknown>;
  /** Retry configuration passed to CF step.do. */
  retries?: { limit: number; delay: string; backoff?: 'constant' | 'linear' | 'exponential' };
  /** Step timeout passed to CF step.do. */
  timeout?: string;
}

export interface FlowConfirmConfig {
  title: string;
  description?: string;
  /** Tenant roles allowed to confirm/deny. */
  roles: string[];
  /** waitForEvent timeout (e.g. '72 hours'). Max 7 days per individual wait. */
  timeout: string;
  /**
   * Behavior when the timeout expires without a decision:
   *  - 'fail'   — the step fails with a SpecyFlowTimeoutError.
   *  - 'deny'   — the timeout is treated as a deny decision.
   *  - 'extend' — the confirmation is re-registered (expires_at refreshed) and
   *               the wait re-armed, up to `maxExtensions` times. Each individual
   *               wait stays bounded by `timeout` (Cloudflare requires a finite
   *               waitForEvent timeout); the re-arm loop makes the wait
   *               effectively open-ended. When extensions are exhausted the
   *               step fails with a SpecyFlowTimeoutError.
   */
  onTimeout: 'fail' | 'deny' | 'extend';
  /** Required when onTimeout='extend': number of re-arm cycles (1..52). */
  maxExtensions?: number;
}

export interface FlowDefinition {
  /** Unique flow ID (lowercase kebab-case). */
  id: string;
  /** Human-readable title (German for dashboard display). */
  title: string;
  description?: string;
  trigger: FlowTrigger;
  steps: FlowStepDefinition[];
  /** Version tag from the producer (semver-like). */
  version?: string;
}

export interface FlowDecisionPayload {
  decision: 'confirm' | 'deny';
  userId: string;
  decidedAt: string;
  confirmationId: string;
}

export interface FlowInstanceParams {
  flowId: string;
  definitionDigest: string;
  trigger: {
    kind: FlowTriggerKind;
    topic?: string;
    payload?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

export interface CompiledFlowRegistry {
  version: 1;
  flows: Record<string, FlowDefinition>;
  digests: Record<string, string>;
  /**
   * Runtime configuration for edge-runtime binding creation.
   * Embedded at compile time by the Core flow compiler.
   */
  runtimeConfig?: {
    tenantId: string;
    projectId: string;
    expectedIssuer: string;
    jwksUrl: string;
    specyApiOrigin?: string;
  };
  /**
   * Topology data for each flow (nodes + edges for UI visualization).
   * Embedded at compile time so the flow runtime can self-register
   * complete flow definitions including topology.
   */
  topologies?: Record<string, {
    nodes: Array<Record<string, unknown>>;
    edges: Array<Record<string, unknown>>;
  }>;
}

/**
 * Identity extracted from a verified ES256 JWT.
 * Matches the SpecyIdentity shape from @specy/edge-runtime.
 * Passed to D1/R2 binding methods for tenant/project-pinned access.
 */
export interface FlowIdentity {
  userId: string;
  tenantId: string;
  projectId?: string;
  subTenantId: string | null;
  tenantRoles: string[];
  isTenantAdmin: boolean;
  audiences: string[];
  expiresAt: number;
  claims: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Validation helpers (shared by compiler and runtime)
// ─────────────────────────────────────────────────────────────────────────────

export function assertValidFlowId(id: string): void {
  if (!FLOW_ID_PATTERN.test(id)) {
    throw new SpecyFlowValidationError(
      `Flow-ID '${id}' ist ungültig. Erlaubt: lowercase kebab-case, max. 64 Zeichen.`,
      'invalid_flow_id',
    );
  }
}

export function assertValidStepId(id: string): void {
  if (!STEP_ID_PATTERN.test(id)) {
    throw new SpecyFlowValidationError(
      `Step-ID '${id}' ist ungültig. Erlaubt: lowercase kebab-case, max. 128 Zeichen. Step-IDs müssen deterministisch sein (CF-Cache-Key).`,
      'invalid_step_id',
    );
  }
}

export function assertValidEventType(type: string): void {
  if (!EVENT_TYPE_CHARSET.test(type)) {
    throw new SpecyFlowValidationError(
      `Event-Typ '${type}' ist ungültig. Cloudflare erlaubt nur Buchstaben, Ziffern, '-' und '_' (max. 100 Zeichen). '.' und ':' werden mit workflow.invalid_event_type abgelehnt.`,
      'invalid_event_type',
    );
  }
}

export function parseWorkflowDuration(duration: string): number {
  const match = /^(\d+)\s*(second|seconds|minute|minutes|hour|hours|day|days)$/i.exec(duration.trim());
  if (!match) {
    throw new SpecyFlowValidationError(
      `Ungültige Dauer '${duration}'. Erlaubt: '<n> seconds|minutes|hours|days'.`,
      'invalid_duration',
    );
  }
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    second: 1000, seconds: 1000,
    minute: 60_000, minutes: 60_000,
    hour: 3_600_000, hours: 3_600_000,
    day: 86_400_000, days: 86_400_000,
  };
  return value * multipliers[unit];
}

export function validateFlowDefinition(flow: FlowDefinition): void {
  assertValidFlowId(flow.id);
  if (!flow.title || typeof flow.title !== 'string') {
    throw new SpecyFlowValidationError(`Flow '${flow.id}' benötigt einen Titel.`, 'missing_flow_title');
  }
  if (!flow.steps || flow.steps.length === 0) {
    throw new SpecyFlowValidationError(`Flow '${flow.id}' benötigt mindestens einen Step.`, 'empty_flow');
  }
  if (flow.steps.length > MAX_STEPS_PER_FLOW) {
    throw new SpecyFlowValidationError(
      `Flow '${flow.id}' hat ${flow.steps.length} Steps. Maximum: ${MAX_STEPS_PER_FLOW}.`,
      'too_many_steps',
    );
  }

  const seenStepIds = new Set<string>();
  for (const step of flow.steps) {
    assertValidStepId(step.id);
    if (seenStepIds.has(step.id)) {
      throw new SpecyFlowValidationError(
        `Doppelte Step-ID '${step.id}' in Flow '${flow.id}'. Step-IDs müssen eindeutig sein.`,
        'duplicate_step_id',
      );
    }
    seenStepIds.add(step.id);

    if (step.kind === 'specy.confirm') {
      const config = step.config as unknown as FlowConfirmConfig;
      if (!config.title || !config.roles || config.roles.length === 0) {
        throw new SpecyFlowValidationError(
          `Confirm-Step '${step.id}' in Flow '${flow.id}' benötigt title und roles.`,
          'invalid_confirm_config',
        );
      }
      const timeoutMs = parseWorkflowDuration(config.timeout);
      if (timeoutMs > MAX_CONFIRMATION_TIMEOUT_MS) {
        throw new SpecyFlowValidationError(
          `Confirm-Step '${step.id}' Timeout überschreitet 7 Tage.`,
          'confirmation_timeout_too_long',
        );
      }
      if (config.onTimeout !== 'fail' && config.onTimeout !== 'deny' && config.onTimeout !== 'extend') {
        throw new SpecyFlowValidationError(
          `Confirm-Step '${step.id}' onTimeout muss 'fail', 'deny' oder 'extend' sein.`,
          'invalid_on_timeout',
        );
      }
      if (config.onTimeout === 'extend') {
        const maxExtensions = config.maxExtensions;
        if (typeof maxExtensions !== 'number' || !Number.isInteger(maxExtensions) || maxExtensions < 1) {
          throw new SpecyFlowValidationError(
            `Confirm-Step '${step.id}' benötigt ein ganzzahliges maxExtensions >= 1 bei onTimeout='extend'.`,
            'invalid_max_extensions',
          );
        }
        if (maxExtensions > MAX_CONFIRMATION_EXTENSIONS) {
          throw new SpecyFlowValidationError(
            `Confirm-Step '${step.id}' maxExtensions überschreitet ${MAX_CONFIRMATION_EXTENSIONS}.`,
            'max_extensions_too_high',
          );
        }
      }
    }

    if (step.kind === 'specy.flows.trigger') {
      const targetFlowId = step.config.flowId as string;
      if (!targetFlowId || !FLOW_ID_PATTERN.test(targetFlowId)) {
        throw new SpecyFlowValidationError(
          `Trigger-Step '${step.id}' benötigt eine gültige flowId.`,
          'invalid_trigger_config',
        );
      }
      if (targetFlowId === flow.id) {
        throw new SpecyFlowValidationError(
          `Flow '${flow.id}' kann sich nicht selbst triggern (direkter Zyklus).`,
          'self_trigger_cycle',
        );
      }
    }
  }
}

/**
 * Detects cycles in the static cross-flow trigger graph.
 * Returns an array of cycle paths (empty if acyclic).
 */
export function detectTriggerCycles(flows: FlowDefinition[]): string[][] {
  const graph = new Map<string, string[]>();
  for (const flow of flows) {
    const targets: string[] = [];
    for (const step of flow.steps) {
      if (step.kind === 'specy.flows.trigger') {
        const target = step.config.flowId as string;
        if (target) targets.push(target);
      }
    }
    graph.set(flow.id, targets);
  }

  const cycles: string[][] = [];
  const visited = new Set<string>();
  const stack = new Set<string>();
  const path: string[] = [];

  function dfs(node: string): void {
    visited.add(node);
    stack.add(node);
    path.push(node);

    for (const neighbor of graph.get(node) ?? []) {
      if (!graph.has(neighbor)) continue; // external/unknown flow — skip
      if (stack.has(neighbor)) {
        const cycleStart = path.indexOf(neighbor);
        cycles.push([...path.slice(cycleStart), neighbor]);
      } else if (!visited.has(neighbor)) {
        dfs(neighbor);
      }
    }

    path.pop();
    stack.delete(node);
  }

  for (const flowId of graph.keys()) {
    if (!visited.has(flowId)) dfs(flowId);
  }

  return cycles;
}

// ─────────────────────────────────────────────────────────────────────────────
// Authoring primitives (used in producer repositories)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Defines a Specy Flow. Used in producer repositories under `specy/flows/`.
 * The definition is declarative data — the Core compiler validates and compiles
 * it into the customer Worker's workflow module.
 */
export function defineFlow(definition: FlowDefinition): FlowDefinition {
  validateFlowDefinition(definition);
  return definition;
}

/**
 * Creates a step definition within a flow. The step ID must be deterministic
 * (it acts as the Cloudflare Workflows step-name cache key).
 */
export function step(
  id: string,
  kind: FlowStepKind,
  config: Record<string, unknown>,
  options?: { title?: string; retries?: FlowStepDefinition['retries']; timeout?: string },
): FlowStepDefinition {
  assertValidStepId(id);
  return {
    id,
    kind,
    config,
    title: options?.title,
    retries: options?.retries,
    timeout: options?.timeout,
  };
}

/**
 * Creates a confirmation step config. The compiled runtime registers a pending
 * decision with the PluraDash confirmation API and waits via `step.waitForEvent`.
 */
export function confirm(config: FlowConfirmConfig): { kind: 'specy.confirm'; config: FlowConfirmConfig } {
  if (!config.title || !config.roles || config.roles.length === 0) {
    throw new SpecyFlowValidationError('confirm() benötigt title und roles.', 'invalid_confirm_config');
  }
  const timeoutMs = parseWorkflowDuration(config.timeout);
  if (timeoutMs > MAX_CONFIRMATION_TIMEOUT_MS) {
    throw new SpecyFlowValidationError('confirm() Timeout überschreitet 7 Tage.', 'confirmation_timeout_too_long');
  }
  if (config.onTimeout === 'extend') {
    const maxExtensions = config.maxExtensions;
    if (typeof maxExtensions !== 'number' || !Number.isInteger(maxExtensions) || maxExtensions < 1) {
      throw new SpecyFlowValidationError(
        "confirm() benötigt ein ganzzahliges maxExtensions >= 1 bei onTimeout='extend'.",
        'invalid_max_extensions',
      );
    }
    if (maxExtensions > MAX_CONFIRMATION_EXTENSIONS) {
      throw new SpecyFlowValidationError(
        `confirm() maxExtensions überschreitet ${MAX_CONFIRMATION_EXTENSIONS}.`,
        'max_extensions_too_high',
      );
    }
  }
  return { kind: 'specy.confirm', config };
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime primitive namespace (executed inside step.do on the customer Worker)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Minimal structural interface for the edge-runtime D1 binding.
 * The actual implementation comes from `@specy/edge-runtime` (generated adapter).
 */
export interface SpecyFlowD1Like {
  listPages(identity: unknown, options?: unknown): Promise<unknown>;
  getPage(identity: unknown, pageId: string): Promise<unknown>;
  listObjects(identity: unknown, objectType: string, options?: unknown): Promise<unknown>;
  getObject(identity: unknown, objectType: string, objectId: string): Promise<unknown>;
}

/**
 * Runtime context passed to step executors. Wired by the compiled
 * `SpecyFlowWorkflow` class from the Worker's env and the instance params.
 */
export interface SpecyFlowRuntimeContext {
  env: Record<string, unknown>;
  identity: unknown;
  params: FlowInstanceParams;
  d1?: SpecyFlowD1Like;
  /** Base URL for arbitrary HTTP calls (allowlist enforced by compiler). */
  fetchFn?: typeof fetch;
  /** Confirmation API origin (PluraDash plugin route). */
  confirmationApiOrigin?: string;
}

/**
 * The `specy` runtime namespace. Each method executes inside a `step.do` closure
 * on the customer Worker, using the project-pinned ES256 identity and the
 * generated edge-runtime D1/R2 adapters.
 */
export function createSpecyPrimitives(ctx: SpecyFlowRuntimeContext) {
  return {
    objects: {
      async read(objectType: string, objectId: string): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.getObject(ctx.identity, objectType, objectId);
      },
      async list(objectType: string, options?: Record<string, unknown>): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.listObjects(ctx.identity, objectType, options);
      },
    },
    schemas: {
      async list(): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.listPages(ctx.identity, { kind: 'schema' });
      },
    },
    forms: {
      async read(formId: string): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.getObject(ctx.identity, 'form', formId);
      },
    },
    products: {
      async list(options?: Record<string, unknown>): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.listObjects(ctx.identity, 'product', options);
      },
      async read(productId: string): Promise<unknown> {
        if (!ctx.d1) throw new SpecyFlowError('D1 binding nicht verfügbar.', 'd1_unavailable', 500);
        return ctx.d1.getObject(ctx.identity, 'product', productId);
      },
    },
    http: {
      async request(url: string, init?: RequestInit): Promise<unknown> {
        // Wrap fetch to preserve global `this` binding (Cloudflare Workers requirement)
        const fetchFn = ctx.fetchFn ?? globalThis.fetch.bind(globalThis);
        const response = await fetchFn(url, init);
        if (!response.ok) {
          throw new SpecyFlowError(
            `HTTP ${response.status} von ${url}`,
            'http_error',
            502,
          );
        }
        const contentType = response.headers.get('content-type') ?? '';
        if (contentType.includes('application/json')) return response.json();
        return response.text();
      },
      async post(url: string, body: unknown): Promise<unknown> {
        return this.request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      },
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Instance ID helpers (definition-digest pinning, D2)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds a definition-digest-pinned workflow instance ID.
 * Format: `<flowId>--<digest8>--<runId>` (hyphens only; CF validates characters).
 */
export function buildFlowInstanceId(flowId: string, definitionDigest: string, runId: string): string {
  const digest8 = definitionDigest.slice(0, 8).toLowerCase();
  return `${flowId}--${digest8}--${runId}`;
}

/**
 * Parses a flow instance ID back into its components.
 */
export function parseFlowInstanceId(instanceId: string): {
  flowId: string;
  digest8: string;
  runId: string;
} | null {
  const parts = instanceId.split('--');
  if (parts.length !== 3) return null;
  return { flowId: parts[0], digest8: parts[1], runId: parts[2] };
}

/**
 * Builds a deterministic child instance ID for cross-flow triggering (D3).
 * Format: `<parentInstanceId>--<stepId>--<childFlowId>`
 */
export function buildChildInstanceId(parentInstanceId: string, stepId: string, childFlowId: string): string {
  return `${parentInstanceId}--${stepId}--${childFlowId}`;
}
