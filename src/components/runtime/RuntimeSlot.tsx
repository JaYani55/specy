import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { getRuntimeManifest, invokeRuntimeAction, type RuntimeManifest } from '@/services/runtimeManifestService';
import { whitelistContextAgainstSchema } from '@/lib/runtimeSchema';
import { getRuntimeBlock } from '@/lib/runtimeBlocks';
import { validateAgainstSchema } from '@/lib/jsonSchemaValidate';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';

/**
 * Core RuntimeSlot Guardrail Engine (specs/plans/hook-registry-runtime-tiers.md §4).
 *
 * The ONLY way a build-time plugin mounts runtime (Tier 1 / Tier 2) content:
 *
 *   1. Fail-closed manifest gating — the target must appear in the tenant
 *      builder manifest (wired, runtime tier, provider enabled for the
 *      tenant, role-allowed). Anything else renders NOTHING (no-op).
 *   2. Explicit context whitelisting — `context` is stripped to exactly the
 *      fields declared in the target's contract_schema before it reaches any
 *      block or the Tier 2 bridge.
 *   3. Tier 1 blocks are validated against the core block registry and the
 *      installation's slot_config; invalid blocks are skipped, never rendered
 *      loosely.
 *   4. Fault isolation — every mount sits inside an ErrorBoundary with a
 *      per-slot render budget (maxWidgets, default 6).
 */

export interface RuntimeSlotBlockConfig {
  type: string;
  props?: Record<string, unknown>;
}

export interface RuntimeSlotEntryConfig {
  mode?: 'tier1' | 'tier2';
  blocks?: RuntimeSlotBlockConfig[];
  iframe_url?: string;
  title?: string;
}

interface RuntimeSlotProps {
  target: string;
  context: Record<string, unknown>;
  /** Per-slot render budget (fault isolation). */
  maxWidgets?: number;
  className?: string;
}

/** Errors thrown by runtime content must never crash the host page. */
class RuntimeSlotErrorBoundary extends React.Component<
  { children: React.ReactNode; target: string },
  { hasError: boolean }
> {
  constructor(props: { children: React.ReactNode; target: string }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: unknown) {
    console.error(`[RuntimeSlot] runtime content failed for ${this.props.target}:`, error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          Runtime-Inhalt wurde aufgrund eines Fehlers ausgeblendet.
        </div>
      );
    }
    return this.props.children;
  }
}

function renderTier1Block(block: RuntimeSlotBlockConfig, installationId: string | null, index: number) {
  const definition = getRuntimeBlock(block.type);
  if (!definition) return null; // unknown block type — fail closed

  const props = block.props ?? {};
  const issues = validateAgainstSchema(props, definition.propsSchema);
  if (issues.length > 0) {
    console.warn(`[RuntimeSlot] block '${block.type}' skipped — props violate the block contract:`, issues);
    return null;
  }

  if (block.type === 'kpi_card') {
    const { label, value, hint } = props as { label: string; value: string | number; hint?: string };
    return (
      <div key={index} className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="text-xs uppercase tracking-wide text-slate-500">{label}</div>
        <div className="mt-1 text-2xl font-semibold text-slate-900 dark:text-slate-100">{String(value)}</div>
        {hint ? <div className="mt-1 text-xs text-slate-500">{hint}</div> : null}
      </div>
    );
  }

  if (block.type === 'data_table') {
    const { title, columns, rows } = props as {
      title?: string;
      columns: Array<{ key: string; label: string }>;
      rows: Array<Record<string, unknown>>;
    };
    return (
      <div key={index} className="overflow-hidden rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        {title ? <div className="border-b border-slate-200 px-4 py-2 text-sm font-medium dark:border-slate-800">{title}</div> : null}
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500 dark:border-slate-800">
              {columns.map((column) => <th key={column.key} className="px-4 py-2">{column.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-b border-slate-100 last:border-0 dark:border-slate-800/60">
                {columns.map((column) => (
                  <td key={column.key} className="px-4 py-2 text-slate-700 dark:text-slate-300">
                    {String(row[column.key] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (block.type === 'chart') {
    const { title, series } = props as { title?: string; series: Array<{ label: string; value: number }> };
    const maxValue = Math.max(...series.map((point) => point.value), 1);
    return (
      <div key={index} className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        {title ? <div className="mb-3 text-sm font-medium">{title}</div> : null}
        <div className="space-y-2">
          {series.map((point) => (
            <div key={point.label} className="flex items-center gap-2">
              <div className="w-28 shrink-0 truncate text-xs text-slate-500">{point.label}</div>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.max(2, Math.round((point.value / maxValue) * 100))}%` }} />
              </div>
              <div className="w-12 shrink-0 text-right text-xs tabular-nums text-slate-600 dark:text-slate-300">{point.value}</div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // schema_form — submits through the core runtime action router.
  if (block.type === 'schema_form') {
    if (!installationId) return null; // actions require an installation
    return (
      <SchemaFormBlock
        key={index}
        installationId={installationId}
        {...(props as {
          title: string;
          action_target: string;
          submit_label?: string;
          fields: Array<{ name: string; label: string; type: 'string' | 'number' | 'boolean'; required?: boolean }>;
        })}
      />
    );
  }

  return null;
}

function SchemaFormBlock({
  installationId,
  title,
  action_target,
  submit_label,
  fields,
}: {
  installationId: string;
  title: string;
  action_target: string;
  submit_label?: string;
  fields: Array<{ name: string; label: string; type: 'string' | 'number' | 'boolean'; required?: boolean }>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {};
      for (const field of fields) {
        const raw = values[field.name] ?? '';
        if (field.type === 'number') payload[field.name] = raw === '' ? null : Number(raw);
        else if (field.type === 'boolean') payload[field.name] = raw === 'true';
        else payload[field.name] = raw;
      }
      await invokeRuntimeAction(installationId, action_target, payload);
      setDone(true);
      setValues({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Aktion fehlgeschlagen.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="mb-3 text-sm font-medium">{title}</div>
      {done ? (
        <div className="text-xs text-emerald-600 dark:text-emerald-400">Erfolgreich übermittelt.</div>
      ) : (
        <div className="space-y-3">
          {fields.map((field) => (
            <div key={field.name} className="space-y-1">
              <Label className="text-xs">{field.label}{field.required ? ' *' : ''}</Label>
              <Input
                type={field.type === 'number' ? 'number' : 'text'}
                value={values[field.name] ?? ''}
                onChange={(event) => setValues((previous) => ({ ...previous, [field.name]: event.target.value }))}
              />
            </div>
          ))}
          {error ? <div className="text-xs text-rose-600 dark:text-rose-400">{error}</div> : null}
          <Button size="sm" onClick={submit} disabled={submitting}>
            {submitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {submit_label ?? 'Absenden'}
          </Button>
        </div>
      )}
    </div>
  );
}

export const RuntimeSlot: React.FC<RuntimeSlotProps> = ({ target, context, maxWidgets = 6, className }) => {
  const [manifest, setManifest] = useState<RuntimeManifest | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getRuntimeManifest()
      .then((value) => { if (!cancelled) setManifest(value); })
      .catch((error) => {
        console.warn('[RuntimeSlot] manifest unavailable — rendering nothing (fail-closed):', error);
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
  }, []);

  const resolved = useMemo(() => {
    if (!manifest) return null;

    // Gate 1: the target must exist as a wired, runtime-exposed hook.
    const hook = manifest.hooks.find((entry) => entry.target === target);
    if (!hook) return null;

    // Gate 2: a visible installation must declare the target — installations
    // may mix providers; core-provider slots are mountable without one (they
    // simply have no slot_config and render nothing).
    const installation = manifest.installations.find((entry) => entry.declaredSlots.includes(target));
    if (!installation && hook.provider !== 'core') return null;

    const config = (installation?.slotConfig[target] ?? null) as RuntimeSlotEntryConfig | null;

    // Gate 3: explicit context whitelisting against the hook contract.
    const whitelisted = whitelistContextAgainstSchema(context, hook.contractSchema);

    return { hook, installation: installation ?? null, config, whitelisted };
  }, [manifest, target, context]);

  if (failed) return null;
  if (!manifest) return null; // silent until the manifest resolves — no layout shift for tenants without runtime plugins
  if (!resolved) return null; // fail-closed no-op

  const { installation, config, whitelisted } = resolved;

  let content: React.ReactNode = null;
  if (config?.mode === 'tier2' && config.iframe_url) {
    // Tier 2 sandboxed bridge: only the whitelisted context crosses the
    // postMessage boundary, never the raw component state.
    content = (
      <iframe
        src={config.iframe_url}
        title={config.title ?? target}
        sandbox="allow-scripts"
        className="h-64 w-full rounded-2xl border border-slate-200 dark:border-slate-800"
        ref={(element) => {
          if (!element) return;
          const post = () => element.contentWindow?.postMessage({ type: 'specy:runtime-context', target, context: whitelisted }, '*');
          element.addEventListener('load', post);
          post();
        }}
      />
    );
  } else if (Array.isArray(config?.blocks)) {
    content = (
      <div className={className ?? 'grid gap-3 sm:grid-cols-2'}>
        {config.blocks.slice(0, maxWidgets).map((block, index) => renderTier1Block(block, installation?.installationId ?? null, index))}
      </div>
    );
  }

  if (!content) return null;

  return (
    <RuntimeSlotErrorBoundary target={target}>
      {content}
    </RuntimeSlotErrorBoundary>
  );
};

export default RuntimeSlot;
