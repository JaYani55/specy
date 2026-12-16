import { useEffect, useRef, useState } from 'react';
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


// Import your pages
import Login from "./pages/Login";
import Register from "./pages/Register";
import RegisterLink from "./pages/RegisterLink";
import Onboarding from "./pages/Onboarding";
import OAuthConsent from "./pages/OAuthConsent";
import OAuthCallback from "./pages/OAuthCallback";
import Events from "./pages/Events";
import Calendar from "./pages/Calendar";
import EventList from "./pages/List";
import CreateEvent from "./pages/CreateEvent";
import EventDetail from "./pages/EventDetail";
import EditEvent from "./pages/EditEvent";
import Profile from "./pages/Profile";
import Settings from "./pages/Settings";
import Me from "./pages/Me";
import ProductDetail from "./pages/ProductDetail";
import ProductCatalogue from "./pages/ProductCatalogue";
import NotFound from "./pages/NotFound";
import TestLoader from "./pages/TestLoader";
import Info from "./pages/Info";
import PageBuilderPage from "./features/page-builder/PageBuilderPage";
import Pages from "./pages/Pages";
import PagesSchemaDetail from "./pages/PagesSchemaDetail";
import SchemaEditorPage from "./features/schema-editor/SchemaEditorPage";
import Forms from "./pages/Forms";
import FormEditor from "./pages/FormEditor";
import FormAnswers from "./pages/FormAnswers";
import FormSharePage from "./pages/FormSharePage";
import PollResultsPage from "./pages/PollResultsPage";
import Objects from "./pages/Objects";
import ObjectDatastreams from "./pages/ObjectDatastreams";
import ObjectEditor from "./pages/ObjectEditor";
import ObjectSharePage from "./pages/ObjectSharePage";
import Specs from "./pages/Specs";
import McpPromptSpecs from "./pages/McpPromptSpecs";
import SpecEditor from "./pages/SpecEditor";

// Import components
import Layout from "./components/layout/Layout";
import ProtectedRoute from "./components/auth/ProtectedRoute";
import { FloatingBugButton } from "./components/bugreporting/FloatingBugButton";
import { FloatingFeedbackButton } from "./components/feedback/FloatingFeedbackButton";

// Import Verwaltung components
import Verwaltung from "./pages/Verwaltung";
import VerwaltungAddMentor from "./pages/VerwaltungAddMentor";
import VerwaltungAllMentors from "./pages/VerwaltungAllMentors";
import VerwaltungAllProducts from "./pages/VerwaltungAllProducts";
import VerwaltungCreateProduct from "./pages/VerwaltungCreateProduct";
import VerwaltungMentorGroups from "./pages/VerwaltungMentorGroups";
import VerwaltungMentorGiveTraits from "./pages/VerwaltungMentorGiveTraits";
import VerwaltungAccounts from "./pages/VerwaltungAccounts";
import VerwaltungMail from "./pages/VerwaltungMail";
import VerwaltungWebhooks from "./pages/VerwaltungWebhooks";
import VerwaltungConnections from "./pages/VerwaltungConnections";
import VerwaltungApi from "./pages/VerwaltungApi";
import VerwaltungBranding from "./pages/VerwaltungBranding";
import Plugins from "./pages/Plugins";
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
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/register/:token" element={<RegisterLink />} />
        <Route path="/onboarding" element={<ProtectedRoute><Onboarding /></ProtectedRoute>} />
        <Route path="/oauth/consent" element={<OAuthConsent />} />
        <Route path="/oauth/callback" element={<OAuthCallback />} />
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

          {/* Admin Routes */}
          <Route path="/admin" element={<ProtectedRoute requiredRole="user"><Verwaltung /></ProtectedRoute>} />
          <Route path="/admin/accounts" element={<ProtectedRoute requiredRole="admin"><VerwaltungAccounts /></ProtectedRoute>} />
          <Route path="/admin/mail" element={<ProtectedRoute requiredRole="user"><VerwaltungMail /></ProtectedRoute>} />
          <Route path="/admin/webhooks" element={<ProtectedRoute requiredRole="user"><VerwaltungWebhooks /></ProtectedRoute>} />
          <Route path="/admin/connections" element={<ProtectedRoute requiredRole="super-admin"><VerwaltungConnections /></ProtectedRoute>} />
          <Route path="/admin/api" element={<ProtectedRoute><VerwaltungApi /></ProtectedRoute>} />
          <Route path="/admin/branding" element={<ProtectedRoute requiredRole="super-admin"><VerwaltungBranding /></ProtectedRoute>} />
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

          <Route path="/test-loader" element={<ProtectedRoute><TestLoader /></ProtectedRoute>} />
        </Route>
        
        {/* Long Share Routes (for backward compatibility) */}
        <Route path="/forms/share/:tenantName/:formShareSlug" element={<FormSharePage />} />
        <Route path="/forms/share/:tenantName/:formShareSlug/results" element={<PollResultsPage />} />
        <Route path="/objects/share/:tenantName/:objectShareSlug" element={<ObjectSharePage />} />
        
        {/* Short Share Routes (New Default) */}
        <Route path="/s/:tenantName/:formShareSlug" element={<FormSharePage />} />
        <Route path="/s/:tenantName/:formShareSlug/results" element={<PollResultsPage />} />
        <Route path="/o/:tenantName/:objectShareSlug" element={<ObjectSharePage />} />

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
