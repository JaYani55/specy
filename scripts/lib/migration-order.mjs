/**
 * scripts/lib/migration-order.mjs
 *
 * The ordered core migration list for the Supabase setup wizard.
 * Extracted from scripts/setup.mjs so tests/coreMigrations.test.mjs can
 * verify ordering contracts (file existence, no duplicates, dependency
 * rules such as "objects.sql before any migration altering public.objects").
 *
 * Contracts enforced by tests/coreMigrations.test.mjs:
 *  - Every listed file exists in migrations/ (storage.sql is generated at
 *    runtime from storage.default.sql — the template must exist instead).
 *  - No duplicates.
 *  - preamble.sql runs first (provides set_current_timestamp_updated_at()
 *    and gen_random_uuid helpers used by nearly every migration).
 *  - Any migration referencing `public.<table>` must have that table created
 *    by itself or by an earlier migration in the order.
 *  - storage.sql is only appended when STORAGE_PROVIDER === 'supabase'.
 */

export const MIGRATION_ORDER_CORE = [
  'preamble.sql',
  'user_profile.sql',
  'roles.sql',
  'employers.sql',
  'user_roles.sql',
  'mentor_groups.sql',
  'companies.sql',
  'staff_registry.sql',
  'products.sql',
  'page_schemas.sql',
  'page_schema_templates.sql',
  'managed_secrets.sql',
  'system_config.sql',
  'forms.sql',
  'forms_answers.sql',
  'forms_notifications.sql',
  'forms_notification_recipient_rls_fix.sql',
  '202609050001_forms_confirmation_and_sender_override.sql',
  '202609050002_remove_custom_from_email.sql',
  '202609050003_form_notification_message.sql',
  '202609060001_form_notification_subject.sql',
  'mail_delivery.sql',
  'forms_published_default.sql',
  'plugins.sql',
  'plugins_config_schema.sql',
  // plugins_webapps.sql adds plugins.kind/external_url/icon_url — must run
  // BEFORE 202605240006_webapps_multi_tenant.sql, which filters on `kind`.
  'plugins_webapps.sql',
  'mentorbooking_products.sql',
  'llm_specs.sql',
  '202608030002_frontend_prompt_specs.sql',
  '202608030003_global_llm_specs.sql',
  '202608030004_global_llm_specs_super_admin_policy.sql',
  'page_schema_specs.sql',
  'llm_specs_default_specy_schema_docs.sql',
  'pages.sql',
  'mentorbooking_events.sql',
  'mentorbooking_events_archive.sql',
  'mentorbooking_notifications.sql',
  'agent_logs.sql',
  'agent_logs_hardening.sql',
  '202610010001_agent_logs_mcp_context.sql',
  '202605240001_multi_tenant_foundation.sql',
  // objects.sql creates public.objects — must run BEFORE the multi-tenant
  // backfill/RLS migrations (202605240002–005), which alter that table.
  'objects.sql',
  '202605240002_multi_tenant_backfill_and_ownership.sql',
  '202605240003_multi_tenant_rls_hardening.sql',
  '202605240004_tenant_assignment_rls_fix.sql',
  '202609070001_mail_queue_retry.sql',
  '202609070002_mail_queue_tenant_scoping.sql',
  '202605240005_console_visibility_hardening.sql',
  '202605240006_webapps_multi_tenant.sql',
  '202605250001_tenant_storage_management.sql',
  '202608300001_tenant_storage_allocation_types.sql',
  '202609030001_tenant_storage_shared_apps_scope.sql',
  '202605310001_markdown_objects.sql',
  '202605310002_markdown_object_share_scope.sql',
  '202606050001_poll_extensions.sql',
  '202606050002_poll_participant_config.sql',
  '202606200001_page_schema_visibility_fix.sql',
  '202608020001_schema_frontend_targets.sql',
  '202608020002_schema_frontend_target_rpc.sql',
  '202608020003_schema_frontend_target_precedence.sql',
  '202608020004_schema_content_scope.sql',
  '202609300001_tenant_local_page_schema_slugs.sql',
  '202608030001_page_publication_timestamp.sql',
  '202608050001_tenant_organization_alias.sql',
  'Auth/Access_hook.sql',
  'Auth/Access_hook_oauth_claims.sql',
  // plugin_claims registry must exist before the hook extension reads it.
  '202609090001_plugin_claims_registry.sql',
  'Auth/Access_hook_plugin_claims.sql',
  // Support-role visibility on core tables + is_support() — moved 1:1 from
  // PluraDash 009 (core/plugin boundary); must run before plugin migrations
  // that reference public.is_support().
  '202609090002_support_role_core_rls.sql',
  // Deployment-state registry (DEPLOYMENT-STATE-TRACKING) — typed replacement
  // for the core_update namespace; backfills from system_config/plugins/
  // plugin_claims, so it must run after all three.
  '202609100001_deployment_state.sql',
  // plugin_claims → plugins(id) FK (cascade) — must run after both tables.
  '202609100002_plugin_claims_ownership.sql',
  // Mail-queue cron gate — replaces trigger_mail_queue_processing() with a
  // work-presence-gated version (skips idle send_email invocations). Must run
  // after 202609070001 (creates the function + cron schedule) and after
  // mail_delivery.sql (mail_delivery_jobs table).
  '202609110001_mail_queue_cron_gate.sql',
  // Repair: re-asserts the canonical claims-reading helpers from
  // 202605240001_multi_tenant_foundation.sql (current_user_roles parses the
  // JWT user_roles claim as a JSON array). Production carried drifted
  // CSV-string-parsing bodies that made is_super_admin() always false; the
  // foundation migration is recorded applied (checksum-clean), so the runner
  // never re-executed the corrected definitions. Must run after 202605240001
  // (replaces its functions) and after every migration whose policies rely on
  // the repaired helpers (202609090002, 202609100001/2) so a fresh install
  // ends in the canonical state.
  '202609290001_repair_current_user_roles_json_claims.sql',
  // Schema classification and definition revisions build on content_scope and tenant-local slugs.
  '202610020001_schema_entity_contract.sql',
  '202610020002_product_page_delete_safety.sql',
  '202610020003_service_product_aggregates.sql',
  '202610020004_product_content_validation.sql',
  '202610020005_product_sequence_permissions.sql',
  '202610030001_event_page_aggregates.sql',
  '202610040001_legacy_string_array_schema_support.sql',
  '202610040002_page_content_templates.sql',
  '202610040003_product_event_custom_fields.sql',
  '202610040004_product_scoped_fields_and_object_sources.sql',
  '202610040005_product_object_projection.sql',
  '202610040006_product_event_dynamic_data_contract.sql',
  '202610040007_product_object_api_access.sql',
  '202610050001_backfill_event_registration_capacity.sql',
  '202610050002_product_delete_with_events.sql',
  '202610050003_product_object_api_independent_from_pages.sql',
  '202610050004_product_schema_reassignment.sql',
  '202610060001_catalogue_schema_unification.sql',
  '202610060002_separate_preview_slug_structure.sql',
  // Page-domain (TLD) registry — tenant ownership + display names. Needs
  // page_schemas, schema_frontend_targets, pages, page_content_templates,
  // mentorbooking_products/events and the multi-tenant helpers
  // (is_super_admin/is_tenant_member), so it must run after all of them.
  '202610110001_page_domains.sql',
  // Repair: re-asserts the canonical catalogue product-aggregate RPC
  // definitions (unified 'event' eligibility). The runner only re-applies
  // checksum-drifted migrations, so a database that recorded the unification
  // without effect keeps the pre-unification 'service-product' check forever —
  // making specy_products_create impossible. Same remedy as
  // 202609290001_repair_current_user_roles_json_claims.sql. Must stay the
  // LAST migration defining these RPCs.
  // Mail-queue cron tuning: reschedules 'mail-queue-processor' from every
  // minute to every 5 minutes (Postgres log-noise reduction) and folds the
  // two per-tick system_config lookups into one query. Needs
  // mail_delivery_jobs (202609070001) and system_config.
  '202610160001_mail_queue_cron_tuning.sql',
  // agent_logs retention: batched cleanup function + daily pg_cron job
  // (14-day default window). Needs agent_logs (agent_logs.sql) and pg_cron.
  '202610160002_agent_logs_retention.sql',
  // Support-role access to agent_logs (retrieve/delete own entries via
  // user_id). Needs agent_logs + user_id column (202610010001) and
  // is_support() (202609090002).
  '202610200001_agent_logs_support_rls.sql',
  // Self-service API tokens (PATs). Needs tenants (202605240001) and
  // is_super_admin() (202605240001/202609290001 repair).
  '202610200002_api_tokens.sql',
  '202611250001_webhook_subscriptions.sql',
  // ─── RBAC Rework (specs/plans/rbac-rework.md) — Phases A/B/C ───
  // Phase A item 1: sub_tenants, tenant_users(sub_tenant_id, tenant_roles),
  // user_profile.active_tenant_id + guard trigger, current_tenant_id() v2.
  // Must run after the multi-tenant foundation (tenants/tenant_users) and
  // after 202610200002_api_tokens only transitively (no dependency).
  '202612010001_tenant_scope_foundation.sql',
  // Phase A item 2: hook v2 — active-membership tenant claims,
  // token_audiences, mint-intent consumption, support-grant expiry check.
  // Must run after 202612010001 (active_tenant_id) and after
  // Auth/Access_hook_plugin_claims.sql (its body is the v2 baseline).
  '202612010002_custom_access_token_hook_v2.sql',
  // Phase A item 3: token_audiences()/has_audience() helpers,
  // api_token_mint_intents (PAT pinning), api_tokens pin columns. Needs
  // sub_tenants (202612010001) for the pinned_sub_tenant_id FK.
  '202612010003_aud_helpers.sql',
  // Phase B item 4: objects tenancy upgrade — sub_tenant_id, version,
  // realtime_enabled, scoped slug uniqueness, object_role_policies,
  // can_access_tenant_scope(), RLS rewrite. Needs sub_tenants (202612010001)
  // and the product-scoped source columns (202610040004).
  '202612010004_objects_tenancy_upgrade.sql',
  // Phase B item 5: patch_object() RFC 6902 RPC + read-projection helpers.
  // Needs object_role_policies + can_access_tenant_scope (202612010004).
  '202612010005_patch_object_rpc.sql',
  // Phase C item 7: tenant_support_grants ledger + membership column +
  // helper expiry enforcement. Must land BEFORE the RLS strip (202612010007).
  '202612010006_tenant_support_grants.sql',
  // Phase C item 8: hard multi-tenancy RLS cutover — removes implicit
  // super-admin/content-admin tenant reach. Must run after the grants
  // tooling (202612010006) so super-admins can self-grant first.
  '202612010007_rls_hard_tenancy_cutover.sql',
  // Phase C item 9: frontend publish tokens + api_token_required flags
  // (opt-in, additive; CI-9 legacy non-regression). Needs sub_tenants
  // (202612010001) and the RLS published-branch narrowing (202612010007).
  '202612010008_frontend_publish_tokens.sql',
  // Hotfix for 202612010002 (hook v2): two statements used the un-parenthesized
  // form `event -> 'claims' - 'sub_tenant_id'`, which Postgres parses as
  // `event -> ('claims' - 'sub_tenant_id')` (binary `-` binds tighter than
  // `->`) → "operator is not unique: unknown - unknown". The availability-first
  // handler then returned PARTIAL claim sets (tenant_id + audiences without
  // tenant_roles/is_tenant_admin; CI-6 legacy strip never ran). This migration
  // re-issues the identical body with the extraction parenthesized. Must run
  // after 202612010002 (supersedes its function body) and 202612010003 (the
  // body references api_token_mint_intents).
  '202612060001_custom_access_token_hook_v2_hotfix.sql',
  // Console published-scope fix (owner decision 2026-12-07): the hard-tenancy
  // cutover's blanket cross-tenant "published" arm on the AUTHENTICATED select
  // policies of pages/forms/llm_specs let any logged-in user read other
  // workspaces' published content through the console. Narrowed to membership
  // + system-owned rows; anon-key public delivery (frontends, share pages,
  // admin-client REST delivery) unchanged. Must run after the cutover
  // (202612010007, whose policies it redefines) and the publish-token
  // migration (202612010008, whose api_token_required closure it preserves).
  '202612070001_console_published_scope_fix.sql',
  // ─── Tenant Roles & Self-Service Registration (specs/plans/
  // tenant-roles-and-self-service-registration.md) — Phases C and B ───
  // Phase C item 1: tenant_role_definitions, builtins seed (all tenants),
  // validation triggers for tenant_users.tenant_roles and
  // object_role_policies.role_name, has_tenant_role/current_tenant_role/
  // list_my_tenant_permissions helpers. MUST land BEFORE 202612080002: link
  // tenant_roles validate against these definitions.
  '202612080001_tenant_role_definitions.sql',
  // Phase B item 1: tenant_registration_links (per-registration vs fixed
  // sub-tenant mode, D15), metadata-only member reads (token_hash column
  // grant), audit trail, atomic consume RPC for the over-acceptance guard.
  // Needs tenant_role_definitions (202612080001) for the tenant_roles
  // validation trigger and sub_tenants (202612010001) for the FK.
  '202612080002_tenant_registration_links.sql',
  // Phase D slice 1 (entry grants substrate): entry_access_grants table +
  // integrity triggers (entry validation/tenant stamping, CI-18 projected-row
  // refusal, D19 policy binding, grantee-role integrity), RLS, audit, and the
  // has_entry_grant/my_entry_grant_policy/project_object_data_by_policy
  // helpers. Needs tenant_role_definitions (202612080001) and
  // object_role_policies (202612010004).
  '202612080003_entry_access_grants.sql',
  // Phase D slice 2: objects grant enforcement — re-issues patch_object /
  // get_object / list_objects_for_caller with grant arms (CI-17: RPC-level
  // only, table SELECT stays staff-tier). Needs 202612080003 helpers.
  '202612080004_entry_grant_object_enforcement.sql',
  // Phase D slice 3: RLS grant arms (select/update) for pages, page_schemas,
  // forms (+ forms_answers read arm; submissions stay ungated, CI-15) and
  // tenant-owned llm_specs (global/system specs excluded, CI-7). Policy bodies
  // re-issued verbatim from 202612070001/202606200001/202605240003 with the
  // has_entry_grant OR arm appended (K15 additive).
  '202612080005_entry_grant_rls_arms.sql',
  // Phase D slice 4: products/events — substrate gains 'product' (bigint key
  // via entry_external_id) and 'event' types, has_product_grant helper, RLS
  // read arms on the aggregate tables, and projection copy-on-sync
  // (sync_object_grants_from_product mirrors live product grants onto the
  // projected object; grants trigger propagates revocations; sync cleanup on
  // product delete). Needs 202612080003 substrate + 202610040005 projection.
  '202612080006_entry_grant_products_events.sql',
  // Chunk 1.6 Phase A (specs/plans/sub-workspace-lifecycle-and-organization-onboarding.md):
  // sub-workspace kinds (explicit/user_bound) + bound_user_id, tenant_users
  // binding/orphan triggers, provision_user_bound_sub_tenant() +
  // delete_sub_tenant() (service_role-only, explicit actor), built-in
  // tenant-role seeding trigger + backfill, sub_tenants RLS own-row narrowing.
  // Needs 202612010001 (sub_tenants), 202612010006 (support grants liveness),
  // 202612080001 (tenant_role_definitions built-ins), 202612080002
  // (tenant_registration_links), 202612080003 (entry_access_grants).
  '202612140001_sub_workspace_lifecycle.sql',
  // Chunk 1.6 isolation hardening: narrows the bare is_tenant_member select
  // policies (object_role_policies, frontend_publish_tokens,
  // tenant_registration_links, tenant_role_definitions,
  // tenant_custom_field_definitions) to root members. Needs 202612140001
  // (is_tenant_root_member comes from 202612010004, but the narrowing is
  // reviewed/landed together with the lifecycle work).
  '202612140002_sub_tenant_isolation_hardening.sql',
  // Chunk 1.6: tenant registration links become copyable anytime — the raw
  // token is stored (token_raw, service-key-only column) alongside the hash
  // so the organization panel can rebuild the full URL (owner decision D30;
  // overrides the show-once/K12 semantics for registration links only).
  // Needs 202612080002 (tenant_registration_links).
  '202612140003_registration_link_token_display.sql',
  // Registration forms (plan specs/plans/registration-forms-and-confirmation-mails.md):
  // every registration link gains an auto-generated forms entry
  // (forms.type = 'registration') carrying the locked system blocks + custom
  // fields; answers are stored with submitted_via = 'registration'. Needs
  // forms.sql (form_type enum, forms table), forms_answers.sql (submitted_via
  // check) and 202612080002 (tenant_registration_links for the new column).
  '202612130001_registration_forms.sql',
  // Legacy-archive tenancy close-out: mentorbooking_events_archive was missed
  // by the multi-tenant pass (no tenant columns, no RLS) — Supabase linter
  // flags it as exposed. Adds owner_user_id/tenant_id (+FKs, DEFAULTs),
  // backfills from company → product → coach, and applies the post-cutover
  // hard-tenancy policy template. Needs companies/mentorbooking_products
  // (created earlier), the tenancy helpers (202605240001/002) and the
  // hard-tenancy helper semantics (202612010007). Placed ABOVE the repair
  // RPC tail entry (202610120001 must stay LAST).
  '202612160001_events_archive_tenant_rls.sql',
  // ─── Sub-Tenancy Rework 2 (Chunk 1.7, specs/plans/sub-tenancy-rework-2-
  // sso-identity.md) — sub-tenants as SSO-only identities ───
  // Hook v2 re-issue: sub-tenant-scoped memberships mint WITHOUT specy-console
  // (strip applied after both resolution paths + pinned-intent intersection,
  // CI-42); resolution consumes the (active_tenant_id, active_sub_tenant_id)
  // pair. Pair guard trigger + switch_active_membership RPC (root wrapper
  // switch_active_tenant preserved); removal hygiene clears the sub-tenant
  // pointer. Needs user_profile/sub_tenants/tenant_users (Chunk 1/1.5/1.6
  // migrations above) and the hook chain (202612010002/202612060001).
  '202612160002_sub_tenant_sso_audiences.sql',
  // Registration-link permission levels (member_level benutzer/team + fixed-
  // mode constraint), cross-tenant overview-card RPC
  // list_my_sub_tenant_memberships(), and the super-admin plugin visibility
  // override column plugins.required_roles. Needs tenant_registration_links
  // (202612080002), sub_tenants (202612010001), plugins (plugins.sql).
  '202612160003_registration_link_levels_and_plugin_visibility.sql',
  // Core Hooks Registry (specs/platform/core-hooks-registry.md): database
  // projection of all core hook targets, backfilled by scripts/
  // sync-core-hooks.mjs from the annotated constants in src/ + api/.
  // Standalone table (references only the preamble updated_at trigger).
  '202612200001_core_hooks.sql',
  // Hook registry provider ownership + runtime tiers (specs/plans/
  // hook-registry-runtime-tiers.md, Phase 1): provider/runtime_tiers/
  // contract_version/contract_schema/required_entitlement/deprecated_since
  // columns, kind CHECK extended with 'slot'/'action', tier + runtime-schema
  // CHECKs, partial runtime-manifest index. Must follow 202612200001.
  '202612200002_hook_registry_providers.sql',
  // Tenant runtime plugins (specs/plans/hook-registry-runtime-tiers.md,
  // Phase 2): per-tenant enablement + least-privilege manifest for runtime
  // Tier 1/Tier 2 plugins, plus the runtime_action_log audit/quota ledger.
  // Both reference public.tenants (202605240001). Service-role only (RLS, no
  // policies) — consumed exclusively through the core runtime routes.
  '202612200003_tenant_runtime_plugins.sql',
  // Tenant attribution for agent_logs (follow-up promised by
  // 202610200001_agent_logs_support_rls.sql): tenant_id column + backfill
  // (schema → slug → user default workspace) and a workspace-scoped select
  // policy (super-admin all, active tenant members their workspace, support
  // own rows). References public.tenants (202605240001), page_schemas and
  // the helper functions (default_tenant_for_user, is_tenant_member,
  // is_support).
  '202612200004_agent_logs_tenancy.sql',
  // Backfill: pages under global default schemas ('blog', 'service-product', …)
  // historically created with tenant_id null (console path) leak into every
  // account's schema listing. Stamps orphans with their owner's default
  // workspace so the pages list can be tenant-scoped. References pages and
  // page_schemas (created early) and follows the tenant-scope cutover chain
  // (202612010001, 202612010007) that defines default_tenant_for_user
  // semantics used here.
  '202612210001_global_schema_page_tenant_backfill.sql',
  // Explicit ownership pointer + audited transfer: tenants.owner_user_id
  // (backfilled from created_by → earliest active root admin; NULL is valid),
  // deferred invariant trigger (non-null owner ⇒ active root-scope
  // membership), repair trigger releasing the pointer when the owner's
  // membership dies, and the service-key-only RPC
  // transfer_tenant_ownership(). The pointer is metadata only — the hook and
  // every RLS helper keep deriving claims/access from tenant_users
  // memberships (CI-6); see specs/platform/multi-tenancy.md §Owner Pointer &
  // Transfer. Depends on tenants/user_profile/tenant_users and the
  // is_super_admin helper from the RBAC chain.
  '202612220001_tenant_owner_transfer.sql',
  // Repair: 202612010007 added the api_token_required publish-token flag to
  // pages/objects/forms but missed page_schemas, while the schema spec
  // endpoints and the visibility matrix select it on every lookup — PostgREST
  // failed with 42703 on databases that had already applied the cutover.
  // Idempotent add column; must run after the tenant cutover chain.
  '202612220002_page_schema_api_token_required.sql',
  // Generic entity-change outbox for the edge-sync queue (managed Edge-DBs
  // plan §3.4): triggers on pages/objects/entry_access_grants/
  // object_role_policies/sub_tenants(AFTER DELETE) + claim/mark RPCs with
  // FOR UPDATE SKIP LOCKED. Drained by the Worker's own cron trigger — no
  // pg_cron/URL config. Depends on pages/objects/entry_access_grants/
  // object_role_policies/sub_tenants (all created earlier).
  '202612220003_edge_sync_outbox.sql',
  // Write-time webhook dispatch for the edge-sync outbox (managed Edge-DBs
  // plan §8.2): pg_net notify trigger on edge_sync_outbox INSERT (debounced,
  // burst-coalescing) calling the core flush route; system_config seeds
  // (edge_sync.webhook_url/secret/mode). Replaces the minute-cron drain.
  // Depends on edge_sync_outbox + system_config (both earlier).
  '202612230001_edge_sync_webhook_dispatch.sql',
  // Provider-agnostic Project Resource Bindings: project resources, deploy
  // targets, cached provider health and append-only audit. Includes partial
  // live-handle/exclusive-resource indexes and service-role-only, atomic
  // generation-fenced status/audit RPCs. Depends on tenants and the shared
  // updated_at trigger; must stay above the catalogue repair-RPC tail.
  '202612260001_project_resource_bindings.sql',
  // Core Projects: stable project identity, workspace RBAC, audit/lifecycle
  // evidence and guarded metadata RPCs. Identity/content expansion follows.
  '202612270001_core_projects_foundation.sql',
  // Expand/contract binding identity plus nullable content scope and integrity
  // triggers. Legacy keys/columns remain during the compatibility window.
  '202612270002_project_identity_content_scope.sql',
  // Non-destructive archive/restore and explicit, evidence-led hard-delete saga.
  '202612270003_project_lifecycle.sql',
  // Dedicated project Edge-DB routing: old/new scope events and projectId
  // envelopes for entity, grant and schema messages.
  '202612270004_project_edge_sync_scope.sql',
  // Global live-binding deletion guards and standalone resource operations.
  '202612280001_project_resource_deletion_guards.sql',
  // Bucket-aware storage identity and atomic shared-quota reservations.
  '202612280002_tenant_storage_bucket_accounting.sql',
  // Atomic project content inventory assignment and content permissions.
  '202612280003_project_content_inventory.sql',
  // Standard-form assignment fix and atomic registration link/form scope.
  '202612280004_project_content_assignment_registration.sql',
  // Avoid cross-table record-field validation in the shared scope trigger.
  '202612280005_fix_content_scope_trigger_fields.sql',
  // Generic deploy aliases, receipts, bundles, executions, checkpoints and outbox.
  '202612290001_trusted_worker_deploy.sql',
  // Correct integer product-source IDs and generic-record field access in the
  // content assignment trigger/RPC. Must stay above the catalogue repair tail.
  '202612290002_fix_content_assignment_record_types.sql',
  // Shared Project Control Center: per-project access modes/grants, effective
  // capabilities, accessible-project filtering and integer page versions.
  // Additive; existing workspace mode remains the default. Must stay above
  // the catalogue repair tail.
  '202612300001_project_control_center.sql',
  // RLS correction: outbox/event and storage-usage triggers must not execute
  // as the dashboard caller; drain RPCs remain service-role-only. Keep above
  // the catalogue repair tail and preserve the latest function bodies.
  '202612300003_outbox_trigger_rls_fix.sql',
  // Aggregate canonical pages inherit their already-authorized schema project
  // only inside the aggregate write guard; shared schemas remain shared.
  '202612300004_aggregate_project_scope.sql',
  // Align create_deploy_execution JSON keys with DeployExecutionRecord so
  // requestValidUntil populates the NOT NULL authorization_valid_until column.
  '202612300005_deploy_execution_review_window.sql',
  // Identify immutable producer attestations by bundle + source + receipt, so
  // source-only review fixes and new receipts can be resubmitted safely.
  '202612300006_deploy_bundle_artifact_identity.sql',
  // Permit generation-fenced checkpoint/confirmation recovery from
  // reconciliation_required and resume deploying on recovery evidence.
  '202612300007_deploy_recovery_checkpoints.sql',
  // Preserve conflicting recovery evidence with a new step attempt instead of
  // silently dropping it when Workflow restarts reuse attempt numbers.
  '202612300008_deploy_checkpoint_evidence_conflicts.sql',
  // Return byte-identical deterministic compilation receipts idempotently;
  // conflicting content or ownership still fails closed.
  '202612300009_compilation_receipt_idempotency.sql',
  // Repair: re-asserts the canonical catalogue product-aggregate RPC
  // definitions (unified 'event' eligibility). The runner only re-applies
  // checksum-drifted migrations, so a database that recorded the unification
  // without effect keeps the pre-unification 'service-product' check forever —
  // making specy_products_create impossible. Same remedy as
  // 202609290001_repair_current_user_roles_json_claims.sql. Must stay the
  // LAST migration defining these RPCs — and the LAST entry in this array
  // (enforced by tests/catalogueEligibilityConsistency.test.mjs), so new
  // migrations go above it.
  '202610120001_repair_catalogue_product_aggregate_rpcs.sql',
];

/**
 * Full migration order for a given storage provider.
 * storage.sql is generated from storage.default.sql (bucket name substituted)
 * and is only needed for Supabase Storage — Cloudflare R2 manages its own
 * permissions outside of Supabase.
 *
 * @param {string} storageProvider 'supabase' | 'r2'
 * @returns {string[]}
 */
export function getMigrationOrder(storageProvider) {
  return [
    ...MIGRATION_ORDER_CORE,
    ...(String(storageProvider).toLowerCase() === 'supabase' ? ['storage.sql'] : []),
  ];
}
