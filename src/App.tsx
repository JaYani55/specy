import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { usePermissions } from "./hooks/usePermissions";
import { fetchWorkspaceState } from "./services/selfWorkspaceService";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider, useTheme } from "./contexts/ThemeContext";
import { AuthProvider, useAuth } from "./contexts/AuthContext";
import { PluginVisibilityProvider, usePluginVisibility } from "./contexts/PluginVisibilityContext";
import { ActiveWorkspaceProvider, useActiveWorkspace } from "./contexts/ActiveWorkspaceContext";
import { DataProvider } from "./contexts/DataContext";
import { FeatureFlagsProvider, useFeatureFlags } from "./contexts/FeatureFlagsContext";
import { Toaster } from "./components/ui/sonner";
import { LoadingState } from "./components/ui/LoadingState";


//
// Route-level code splitting: every page is a lazy chunk. The main chunk only
// carries the auth shell, layout and shared UI — page code (incl. the heavy
// page-builder / schema-editor / Tiptap / dnd-kit clusters) loads on demand.
// Enforced by tests/frontendBundleBudget.test.mjs.
//
const Login = lazy(() => import("./pages/Login"));
const Register = lazy(() => import("./pages/Register"));
const RegisterLink = lazy(() => import("./pages/RegisterLink"));
const Onboarding = lazy(() => import("./pages/Onboarding"));
const OAuthConsent = lazy(() => import("./pages/OAuthConsent"));
const OAuthCallback = lazy(() => import("./pages/OAuthCallback"));
const Events = lazy(() => import("./pages/Events"));
const Calendar = lazy(() => import("./pages/Calendar"));
const EventList = lazy(() => import("./pages/List"));
const CreateEvent = lazy(() => import("./pages/CreateEvent"));
const EventDetail = lazy(() => import("./pages/EventDetail"));
const EditEvent = lazy(() => import("./pages/EditEvent"));
const Profile = lazy(() => import("./pages/Profile"));
const Settings = lazy(() => import("./pages/Settings"));
const Me = lazy(() => import("./pages/Me"));
const ProductDetail = lazy(() => import("./pages/ProductDetail"));
const ProductCatalogue = lazy(() => import("./pages/ProductCatalogue"));
const Info = lazy(() => import("./pages/Info"));
const PageBuilderPage = lazy(() => import("./features/page-builder/PageBuilderPage"));
const Pages = lazy(() => import("./pages/Pages"));
const PagesSchemaDetail = lazy(() => import("./pages/PagesSchemaDetail"));
const SchemaEditorPage = lazy(() => import("./features/schema-editor/SchemaEditorPage"));
const Forms = lazy(() => import("./pages/Forms"));
const FormEditor = lazy(() => import("./pages/FormEditor"));
const FormAnswers = lazy(() => import("./pages/FormAnswers"));
const FormSharePage = lazy(() => import("./pages/FormSharePage"));
const PollResultsPage = lazy(() => import("./pages/PollResultsPage"));
const Objects = lazy(() => import("./pages/Objects"));
const ObjectDatastreams = lazy(() => import("./pages/ObjectDatastreams"));
const ObjectEditor = lazy(() => import("./pages/ObjectEditor"));
const ObjectSharePage = lazy(() => import("./pages/ObjectSharePage"));
const Specs = lazy(() => import("./pages/Specs"));
const McpPromptSpecs = lazy(() => import("./pages/McpPromptSpecs"));
const SpecEditor = lazy(() => import("./pages/SpecEditor"));

// Import components (used on every route — stay eager)
import Layout from "./components/layout/Layout";
import ProtectedRoute from "./components/auth/ProtectedRoute";
import { FloatingBugButton } from "./components/bugreporting/FloatingBugButton";
import { FloatingFeedbackButton } from "./components/feedback/FloatingFeedbackButton";
import NotFound from "./pages/NotFound";

// Import Verwaltung components
const Verwaltung = lazy(() => import("./pages/Verwaltung"));
const VerwaltungAddMentor = lazy(() => import("./pages/VerwaltungAddMentor"));
const VerwaltungAllMentors = lazy(() => import("./pages/VerwaltungAllMentors"));
const VerwaltungAllProducts = lazy(() => import("./pages/VerwaltungAllProducts"));
const VerwaltungCreateProduct = lazy(() => import("./pages/VerwaltungCreateProduct"));
const VerwaltungMentorGroups = lazy(() => import("./pages/VerwaltungMentorGroups"));
const VerwaltungMentorGiveTraits = lazy(() => import("./pages/VerwaltungMentorGiveTraits"));
const VerwaltungAccounts = lazy(() => import("./pages/VerwaltungAccounts"));
const VerwaltungMail = lazy(() => import("./pages/VerwaltungMail"));
const VerwaltungWebhooks = lazy(() => import("./pages/VerwaltungWebhooks"));
const VerwaltungConnections = lazy(() => import("./pages/VerwaltungConnections"));
const VerwaltungApi = lazy(() => import("./pages/VerwaltungApi"));
const VerwaltungUiHooks = lazy(() => import("./pages/VerwaltungUiHooks"));
const VerwaltungBranding = lazy(() => import("./pages/VerwaltungBranding"));
const VerwaltungBindings = lazy(() => import("./pages/VerwaltungBindings"));
const Plugins = lazy(() => import("./pages/Plugins"));
const Projects = lazy(() => import("./pages/Projects"));
const ProjectDetail = lazy(() => import("./pages/ProjectDetail"));

/**
 * Suspense boundary for lazy route chunks outside ProtectedRoute (public
 * pages). Protected routes get their Suspense inside ProtectedRoute so the
 * surrounding Layout stays mounted while a page chunk loads.
 */
const LazyPage = ({ Page }: { Page: React.ComponentType }) => (
  <Suspense fallback={<LoadingState fullHeight={true} />}>
    <Page />
  </Suspense>
);
import { getDefaultLandingPath, getStoredSetting, resolveDefaultLandingView } from './services/defaultLandingService';

// Plugin loader — provides build-time routes from installed plugins
import { getPluginPublicRoutes, getPluginRoutes } from "./plugins/loader";
import type { PluginFeatureFlagState } from "./plugins/loader";
import { readSessionScope, isSubTenantScopedScope } from '@/lib/sessionScope';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnMount: false,
      refetchOnReconnect: false,
      retry: false,
    },
  },
});

// Create a new component for the root route
const RootRoute = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [isLoading, setIsLoading] = useState(true);
  
  useEffect(() => {
    const loadDefaultView = async () => {
      if (user) {
        const storedDefaultView = getStoredSetting(user.id, 'default_view', '');
        const resolvedDefaultView = await resolveDefaultLandingView(storedDefaultView, user.roles);
        const resolvedPath = await getDefaultLandingPath(resolvedDefaultView, user.roles);

        navigate(resolvedPath, { replace: true });
      }
      setIsLoading(false);
    };
    
    loadDefaultView();
  }, [user, navigate]);
  
  if (isLoading) {
    return <LoadingState fullHeight={true} />;
  }
  
  return <Navigate to="/events" replace />;
};

const LegacySpecDetailRedirect = () => {
  const { specSlug } = useParams<{ specSlug: string }>();
  return <Navigate to={specSlug ? `/mcp/${specSlug}` : '/mcp'} replace />;
};

const LegacyProductDetailRedirect = () => {
  const { productId } = useParams<{ productId: string }>();
  return <Navigate to={productId ? `/products/manage/${productId}` : '/products/manage'} replace />;
};

// Add this component to update document language
const DocumentLanguageUpdater = () => {
  const { language } = useTheme();
  
  useEffect(() => {
    document.documentElement.lang = language === 'en' ? 'en' : 'de';
    document.title = 'ServiceCMS';
  }, [language]);
  
  return null;
};

/**
 * Onboarding guard (Chunk 1.6 Phase C, CI-25).
 *
 * Redirects to /onboarding ONLY after the SERVER confirms the user holds no
 * active membership — the client-side workspace resolution (membership →
 * tenant RLS chain) can come up empty for reasons that are NOT
 * "workspace-less" (resolution errors, visibility quirks), and a false
 * redirect must never happen for a user who has a workspace.
 *
 * - Platform roles (super-admin/admin) are always exempt: under hard tenancy
 *   they hold no implicit tenant access and often no memberships at all.
 * - Self-healing: anyone landing on /onboarding who actually HAS a workspace
 *   (or is a platform admin) is navigated back to the app.
 * - Users with memberships open the last-used workspace (pickInitialTenantId
 *   prefers the stored active workspace).
 */
const WorkspaceOnboardingGuard = () => {
  const { user } = useAuth();
  const { options, loading, loadError } = useActiveWorkspace();
  const permissions = usePermissions();
  const location = useLocation();
  const navigate = useNavigate();
  const checkingRef = useRef(false);

  const isPlatformAdmin =
    permissions.userRoles.includes('super-admin') || permissions.userRoles.includes('admin');

  useEffect(() => {
    if (!user || loading) return;

    // Chunk 1.7 (CI-31): the gating keys on the ACTIVE membership's scope
    // (the sub_tenant_id CLAIM — authoritative even for legacy tokens that
    // still carry a stale specy-console audience), never on the account.
    // A sub-tenant-scoped session has no console surface: the onboarding
    // workspace-overview replaces the app shell. A user with a root
    // membership elsewhere (personal workspace, own workspace, team) is
    // exempt — the claim pair is per-session, not per-account.
    let cancelled = false;
    const evaluate = async () => {
      const scope = await readSessionScope();
      if (cancelled) return;
      if (isSubTenantScopedScope(scope)) {
        if (!location.pathname.startsWith('/onboarding')) {
          navigate('/onboarding', { replace: true });
        }
        return;
      }

      // Self-heal: on /onboarding with a real workspace (or platform role), go back.
      if (location.pathname === '/onboarding') {
        if (!loadError && (options.length > 0 || isPlatformAdmin)) {
          navigate('/', { replace: true });
        }
        return;
      }

      if (loadError || options.length > 0 || isPlatformAdmin) return;

      // Client resolution says "no workspace" — confirm with the server before
      // redirecting. Server unreachable → never trap the user.
      if (checkingRef.current) return;
      checkingRef.current = true;
      fetchWorkspaceState()
        .then((state) => {
          if (!state.hasActiveMembership && !location.pathname.startsWith('/onboarding')) {
            navigate('/onboarding', { replace: true });
          }
        })
        .catch(() => {
          /* resolution failed — keep the user where they are */
        })
        .finally(() => {
          checkingRef.current = false;
        });
    };
    void evaluate();
    return () => { cancelled = true; };
  }, [user, loading, loadError, options.length, isPlatformAdmin, location.pathname, navigate]);

  return null;
};

// Content component must be used inside Router
const AppContent = () => {
  const { user, loading } = useAuth();
  const { flags } = useFeatureFlags();
  const pluginFeatureFlags = flags as PluginFeatureFlagState;
  const pluginVisibility = usePluginVisibility();

  if (loading) {
    return <LoadingState fullHeight={true} />;
  }

  return (
    <>
      <DocumentLanguageUpdater />
      <Routes>
        <Route path="/login" element={<LazyPage Page={Login} />} />
        <Route path="/register" element={<LazyPage Page={Register} />} />
        <Route path="/register/:token" element={<LazyPage Page={RegisterLink} />} />
        <Route path="/onboarding" element={<ProtectedRoute><Onboarding /></ProtectedRoute>} />
        <Route path="/oauth/consent" element={<LazyPage Page={OAuthConsent} />} />
        <Route path="/oauth/callback" element={<LazyPage Page={OAuthCallback} />} />
        <Route path="/" element={<RootRoute />} />
        
        {/* Wrap all protected routes with Layout */}
        <Route element={<><WorkspaceOnboardingGuard /><Layout /></>}>
          <Route 
            path="/events" 
            element={
              <ProtectedRoute>
                <Events />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/calendar" 
            element={
              <ProtectedRoute>
                <Calendar />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/list" 
            element={
              <ProtectedRoute>
                <EventList />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/create-event" 
            element={
              <ProtectedRoute>
                <CreateEvent />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/events/:id" 
            element={
              <ProtectedRoute>
                <EventDetail />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/edit-event/:id" 
            element={
              <ProtectedRoute>
                <EditEvent />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/profile" 
            element={
              <ProtectedRoute>
                <Profile />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/profile/:userId" 
            element={
              <ProtectedRoute>
                <Profile />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/settings" 
            element={
              <ProtectedRoute>
                <Settings />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/me" 
            element={
              <ProtectedRoute>
                <Me />
              </ProtectedRoute>
            }
             
          />
          <Route
            path="/info"
            element={
              <ProtectedRoute>
                <Info />
              </ProtectedRoute>
            }
          />
          <Route 
            path="/pagebuilder/:id" 
            element={
              <ProtectedRoute>
                <PageBuilderPage />
              </ProtectedRoute>
            } 
          />

          {/* Pages Routes */}
          <Route path="/pages" element={<ProtectedRoute requiredRole="user"><Pages /></ProtectedRoute>} />
          <Route path="/products" element={<ProtectedRoute requiredRole="user"><Navigate to="/products/manage" replace /></ProtectedRoute>} />
          <Route path="/products/schemas" element={<ProtectedRoute requiredRole="user"><Navigate to="/products/manage" replace /></ProtectedRoute>} />
          <Route path="/products/manage" element={<ProtectedRoute requiredRole="user"><ProductCatalogue /></ProtectedRoute>} />
          <Route path="/products/manage/legacy" element={<ProtectedRoute requiredRole="user"><VerwaltungAllProducts /></ProtectedRoute>} />
          <Route path="/products/manage/new" element={<ProtectedRoute requiredRole="user"><VerwaltungCreateProduct /></ProtectedRoute>} />
          <Route path="/products/manage/:productId" element={<ProtectedRoute><ProductDetail /></ProtectedRoute>} />
          <Route path="/pages/schema/new" element={<ProtectedRoute requiredRole="user"><SchemaEditorPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:tenantSlug/:schemaSlug/settings" element={<ProtectedRoute requiredRole="user"><SchemaEditorPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:tenantSlug/:schemaSlug/new" element={<ProtectedRoute requiredRole="user"><PageBuilderPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:tenantSlug/:schemaSlug/edit/:pageId" element={<ProtectedRoute requiredRole="user"><PageBuilderPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:tenantSlug/:schemaSlug" element={<ProtectedRoute requiredRole="user"><PagesSchemaDetail /></ProtectedRoute>} />
          <Route path="/pages/schema/:schemaSlug" element={<ProtectedRoute requiredRole="user"><PagesSchemaDetail /></ProtectedRoute>} />
          <Route path="/pages/schema/:schemaSlug/settings" element={<ProtectedRoute requiredRole="user"><SchemaEditorPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:schemaSlug/new" element={<ProtectedRoute requiredRole="user"><PageBuilderPage /></ProtectedRoute>} />
          <Route path="/pages/schema/:schemaSlug/edit/:pageId" element={<ProtectedRoute requiredRole="user"><PageBuilderPage /></ProtectedRoute>} />

          <Route path="/forms" element={<ProtectedRoute requiredRole="user"><Forms /></ProtectedRoute>} />
          <Route path="/forms/new" element={<ProtectedRoute requiredRole="user"><FormEditor /></ProtectedRoute>} />
          <Route path="/forms/:formId" element={<ProtectedRoute requiredRole="user"><FormEditor /></ProtectedRoute>} />
          <Route path="/forms/:formId/answers" element={<ProtectedRoute requiredRole="user"><FormAnswers /></ProtectedRoute>} />

          <Route path="/objects" element={<ProtectedRoute requiredRole="user"><Objects /></ProtectedRoute>} />
          <Route path="/objects/datastreams" element={<ProtectedRoute requiredRole="user"><ObjectDatastreams /></ProtectedRoute>} />
          <Route path="/objects/new" element={<ProtectedRoute requiredRole="user"><ObjectEditor /></ProtectedRoute>} />
          <Route path="/objects/:objectId" element={<ProtectedRoute requiredRole="user"><ObjectEditor /></ProtectedRoute>} />
          <Route path="/mcp" element={<ProtectedRoute requiredRole="user"><Specs /></ProtectedRoute>} />
          <Route path="/mcp/specs" element={<ProtectedRoute requiredRole="user"><McpPromptSpecs /></ProtectedRoute>} />
          <Route path="/mcp/new" element={<ProtectedRoute requiredRole="user"><SpecEditor /></ProtectedRoute>} />
          <Route path="/mcp/:specSlug" element={<ProtectedRoute requiredRole="user"><SpecEditor /></ProtectedRoute>} />
          <Route path="/specs" element={<Navigate to="/mcp" replace />} />
          <Route path="/specs/new" element={<Navigate to="/mcp/new" replace />} />
          <Route path="/specs/:specSlug" element={<LegacySpecDetailRedirect />} />

          <Route path="/projects" element={<ProtectedRoute requiredRole="user"><Projects /></ProtectedRoute>} />
          <Route path="/projects/:projectId" element={<ProtectedRoute requiredRole="user"><ProjectDetail /></ProtectedRoute>} />

          {/* Admin Routes */}
          <Route path="/admin" element={<ProtectedRoute requiredRole="user"><Verwaltung /></ProtectedRoute>} />
          <Route path="/admin/accounts" element={<ProtectedRoute requiredRole="admin"><VerwaltungAccounts /></ProtectedRoute>} />
          <Route path="/admin/mail" element={<ProtectedRoute requiredRole="user"><VerwaltungMail /></ProtectedRoute>} />
          <Route path="/admin/webhooks" element={<ProtectedRoute requiredRole="user"><VerwaltungWebhooks /></ProtectedRoute>} />
          <Route path="/admin/connections" element={<ProtectedRoute requiredRole="super-admin"><VerwaltungConnections /></ProtectedRoute>} />
          <Route path="/admin/api" element={<ProtectedRoute><VerwaltungApi /></ProtectedRoute>} />
          <Route path="/admin/ui-hooks" element={<ProtectedRoute><VerwaltungUiHooks /></ProtectedRoute>} />
          <Route path="/admin/branding" element={<ProtectedRoute requiredRole="super-admin"><VerwaltungBranding /></ProtectedRoute>} />
          <Route path="/admin/bindings" element={<ProtectedRoute requiredRole="super-admin"><VerwaltungBindings /></ProtectedRoute>} />
          <Route path="/admin/add-mentor" element={<ProtectedRoute requiredRole="user"><VerwaltungAddMentor /></ProtectedRoute>} />
          <Route path="/admin/all-mentors" element={<ProtectedRoute requiredRole="user"><VerwaltungAllMentors /></ProtectedRoute>} />
          <Route path="/admin/all-products" element={<ProtectedRoute requiredRole="user"><Navigate to="/products/manage" replace /></ProtectedRoute>} />
          <Route path="/admin/create-product" element={<ProtectedRoute requiredRole="user"><Navigate to="/products/manage/new" replace /></ProtectedRoute>} />
          <Route path="/admin/product/:productId" element={<ProtectedRoute><LegacyProductDetailRedirect /></ProtectedRoute>} />
          <Route 
            path="/admin/trait" 
            element={
              <ProtectedRoute>
                <VerwaltungMentorGroups />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/admin/traitsmentorassign" 
            element={
              <ProtectedRoute>
                <VerwaltungMentorGiveTraits />
              </ProtectedRoute>
            } 
          />
          {/* Plugins */}
          <Route path="/plugins" element={<ProtectedRoute requiredRole="admin"><Plugins /></ProtectedRoute>} />

          {/* Dynamic plugin routes (build-time, from src/plugins/registry.ts) */}
          {getPluginRoutes(user?.roles ?? [], pluginFeatureFlags, pluginVisibility.overrides).map((r) => (
            <Route
              key={r.path}
              path={r.path}
              element={
                <ProtectedRoute requiredRole={r.requiredRole}>
                  <r.component />
                </ProtectedRoute>
              }
            />
          ))}

        </Route>
        
        {/* Long Share Routes (for backward compatibility) */}
        <Route path="/forms/share/:tenantName/:formShareSlug" element={<LazyPage Page={FormSharePage} />} />
        <Route path="/forms/share/:tenantName/:formShareSlug/results" element={<LazyPage Page={PollResultsPage} />} />
        <Route path="/objects/share/:tenantName/:objectShareSlug" element={<LazyPage Page={ObjectSharePage} />} />
        
        {/* Short Share Routes (New Default) */}
        <Route path="/s/:tenantName/:formShareSlug" element={<LazyPage Page={FormSharePage} />} />
        <Route path="/s/:tenantName/:formShareSlug/results" element={<LazyPage Page={PollResultsPage} />} />
        <Route path="/o/:tenantName/:objectShareSlug" element={<LazyPage Page={ObjectSharePage} />} />

        {/* Public plugin routes (no auth gate, e.g. workspace invitation acceptance) */}
        {getPluginPublicRoutes().map((r) => (
          <Route
            key={r.path}
            path={r.path}
            element={<r.component />}
          />
        ))}

        <Route path="*" element={<NotFound />} />
      </Routes>
      
      {/* <FloatingBugButton /> */}
      <FloatingFeedbackButton />
      <Toaster />
    </>
  );
};

const App = () => {
  useEffect(() => {
    const originalConsoleError = console.error;
    console.error = (...args) => {
      originalConsoleError.apply(console, args);
    };

    window.addEventListener('error', (event) => {
      const errorRegion = document.createElement('div');
      errorRegion.setAttribute('role', 'alert');
      errorRegion.setAttribute('aria-live', 'assertive');
      errorRegion.className = 'sr-only';
      errorRegion.textContent = 'An error occurred. Please refresh the page or contact support.';
      document.body.appendChild(errorRegion);
      
      setTimeout(() => {
        document.body.removeChild(errorRegion);
      }, 5000);
    });

    return () => {
      // Cleanup code
    };
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <FeatureFlagsProvider>
        <BrowserRouter>
          <AuthProvider>
            <PluginVisibilityProvider>
            <ActiveWorkspaceProvider>
              <DataProvider>
                <AppContent />
              </DataProvider>
            </ActiveWorkspaceProvider>
            </PluginVisibilityProvider>
          </AuthProvider>
        </BrowserRouter>
        </FeatureFlagsProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
};

export default App;
