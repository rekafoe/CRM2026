// frontend/src/main.tsx
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Routes, Route, Navigate, useParams } from 'react-router-dom';
import { getCurrentUser } from './api';
import LoginPage from './pages/LoginPage';
import { QueryProvider } from './providers/QueryProvider';
import { ToastProvider } from './components/Toast';
import './styles/fonts.css';
import './styles/tokens.css';
import './index.css';
import './styles/themes.css';
import './styles/utilities.css';
import './styles/theme-polish.css';
import './styles/density.css';
import './styles/skeleton.css';
import { APP_CONFIG } from './types';
import { ErrorBoundary } from './components/optimized/ErrorBoundary';
import { ensureCrmAppearance, useCrmAppearance } from './hooks/useCrmAppearance';
import { PoolLoader } from './components/orderPool/PoolLoader';
import { clearChunkReloadParam, tryReloadForStaleChunk } from './utils/chunkRecovery';

clearChunkReloadParam();
ensureCrmAppearance();

if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    tryReloadForStaleChunk();
  });
}

const CrmAppearance: React.FC = () => {
  useCrmAppearance();
  return null;
};

const LoadingFallback: React.FC = () => (
  <div className="loading-overlay">Загрузка...</div>
);

/** Старый URL → master-редактор в adminpanel. */
const DesignEditorLegacyRedirect: React.FC = () => {
  const { templateId } = useParams<{ templateId: string }>();
  return <Navigate to={`/adminpanel/design-editor/${templateId ?? ''}`} replace />;
};

const LazyApp = React.lazy(() => import('./app'));
const LazyDailyReportPage = React.lazy(() =>
  import('./pages/DailyReportPage').then((m) => ({ default: m.DailyReportPage }))
);
const LazyOrderPoolPage = React.lazy(() =>
  import('./pages/OrderPoolPage').then((m) => ({ default: m.OrderPoolPage }))
);
const LazyAdminPanelPage = React.lazy(() =>
  import('./pages/AdminPanelPage').then((m) => ({ default: m.AdminPanelPage }))
);
const LazyEarningsPage = React.lazy(() =>
  import('./pages/EarningsPage').then((m) => ({ default: m.EarningsPage }))
);
const LazyCustomersPage = React.lazy(() =>
  import('./pages/admin/CustomersAdminPage').then((m) => ({ default: m.default }))
);
const LazyKnowledgeCatalogPage = React.lazy(() =>
  import('./features/knowledgeBase').then((m) => ({ default: m.KnowledgeCatalogPage }))
);
const LazyKnowledgeArticlePage = React.lazy(() =>
  import('./features/knowledgeBase').then((m) => ({ default: m.KnowledgeArticlePage }))
);
const LazyKnowledgeEditorPage = React.lazy(() =>
  import('./features/knowledgeBase').then((m) => ({ default: m.KnowledgeEditorPage }))
);
const LazyKnowledgeProposalPage = React.lazy(() =>
  import('./features/knowledgeBase').then((m) => ({ default: m.KnowledgeProposalPage }))
);
const LazyDesignTemplatesPage = React.lazy(() =>
  import('./pages/admin/DesignTemplatesPage').then((m) => ({ default: m.DesignTemplatesPage }))
);
const LazyTasksPage = React.lazy(() =>
  import('./features/tasks/TasksPage').then((m) => ({ default: m.TasksPage }))
);
const LazyAiChatPage = React.lazy(() =>
  import('./features/aiChat/AiChatPage').then((m) => ({ default: m.AiChatPage }))
);

function RequireAuth({ children }: { children: JSX.Element }) {
  const token = typeof window !== 'undefined' ? localStorage.getItem(APP_CONFIG.storage.token) : null;
  const sessDate = typeof window !== 'undefined' ? localStorage.getItem(APP_CONFIG.storage.sessionDate) : null;
  const today = new Date().toISOString().slice(0,10);
  if (!token) return <Navigate to="/login" replace />;
  if (sessDate && sessDate !== today) {
    // Session expired by date turnover, force re-auth
    localStorage.removeItem(APP_CONFIG.storage.token);
    localStorage.removeItem(APP_CONFIG.storage.role);
    return <Navigate to="/login" replace />;
  }
  return children;
}

function RequireAdmin({ children }: { children: JSX.Element }) {
  const role = typeof window !== 'undefined' ? localStorage.getItem(APP_CONFIG.storage.role) : null;
  if (role !== 'admin') return <Navigate to="/" replace />;
  return children;
}

function OrderPoolPageWrapper() {
  const [user, setUser] = React.useState<{
    id: number;
    name: string;
    role: string;
    department_id?: number | null;
  } | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [isUnauthorized, setIsUnauthorized] = React.useState(false);
  const retryTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = React.useRef(true);

  const loadUser = React.useCallback((attempt = 0) => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setLoading(true);
    setError(null);
    setIsUnauthorized(false);

    getCurrentUser()
      .then((r) => {
        if (!mountedRef.current) return;
        setUser(r.data);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current) return;
        const status = (err as { status?: number })?.status;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Не удалось связаться с сервером';
        if (status === 401) {
          setUser(null);
          setIsUnauthorized(true);
          setError(message);
          setLoading(false);
          return;
        }
        if (attempt < 1) {
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (mountedRef.current) {
              loadUser(attempt + 1);
            }
          }, 1200);
          return;
        }
        setUser(null);
        setError(message);
        setLoading(false);
      });
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    loadUser(0);
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [loadUser]);

  if (loading) {
    return (
      <div className="order-pool-page order-pool-page--loading">
        <PoolLoader label="Загружаем пул заказов" />
      </div>
    );
  }
  if (!user) {
    return (
      <div
        className="error-message"
        style={{
          maxWidth: 460,
          margin: '64px auto',
          padding: 24,
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ fontWeight: 700, fontSize: 16 }}>Ошибка загрузки пользователя</div>
        {error ? <div style={{ fontSize: 13, opacity: 0.85 }}>{error}</div> : null}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 4 }}>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => loadUser(0)}
          >
            Повторить
          </button>
          <a
            href={isUnauthorized ? '/login' : '/'}
            className="btn"
            style={{ textDecoration: 'none' }}
          >
            {isUnauthorized ? 'Войти снова' : 'На главную'}
          </a>
        </div>
      </div>
    );
  }

  return (
    <React.Suspense fallback={<div className="order-pool-page order-pool-page--loading"><PoolLoader label="Загружаем пул заказов" /></div>}>
      <LazyOrderPoolPage
        currentUserId={user.id}
        currentUserName={user.name}
        isAdmin={user.role === 'admin'}
        currentUserDepartmentId={user.department_id ?? null}
      />
    </React.Suspense>
  );
}

// Отключаем изменение значения скроллом мыши для всех input[type="number"]
if (typeof window !== 'undefined') {
  document.addEventListener('wheel', (e) => {
    const target = e.target as HTMLElement;
    if (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'number' && document.activeElement === target) {
      e.preventDefault();
    }
  }, { passive: false });
}

// Проверяем, не создан ли уже root
let root = (window as any).__reactRoot;
if (!root) {
  root = ReactDOM.createRoot(document.getElementById('root')!);
  (window as any).__reactRoot = root;
}

root.render(
  <ErrorBoundary>
    <QueryProvider>
      <ToastProvider>
        <CrmAppearance />
        <BrowserRouter future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
          <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/"
            element={
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyApp />
                </React.Suspense>
              </RequireAuth>
            }
          />
          <Route path="/order-pool" element={<RequireAuth><OrderPoolPageWrapper /></RequireAuth>} />
          <Route path="/tasks" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyTasksPage /></React.Suspense></RequireAuth>} />
          <Route path="/ai-chat" element={<RequireAuth><RequireAdmin><React.Suspense fallback={<LoadingFallback />}><LazyAiChatPage /></React.Suspense></RequireAdmin></RequireAuth>} />
          <Route path="/knowledge" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyKnowledgeCatalogPage /></React.Suspense></RequireAuth>} />
          <Route path="/knowledge/new" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyKnowledgeEditorPage /></React.Suspense></RequireAuth>} />
          <Route path="/knowledge/articles/:id" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyKnowledgeArticlePage /></React.Suspense></RequireAuth>} />
          <Route path="/knowledge/articles/:id/edit" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyKnowledgeEditorPage /></React.Suspense></RequireAuth>} />
          <Route path="/knowledge/proposals/:id" element={<RequireAuth><React.Suspense fallback={<LoadingFallback />}><LazyKnowledgeProposalPage /></React.Suspense></RequireAuth>} />
          <Route
            path="/reports"
            element={
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyDailyReportPage />
                </React.Suspense>
              </RequireAuth>
            }
          />
          <Route
            path="/adminpanel/*"
            element={
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyAdminPanelPage />
                </React.Suspense>
              </RequireAuth>
            }
          />
          <Route
            path="/earnings"
            element={
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyEarningsPage />
                </React.Suspense>
              </RequireAuth>
            }
          />
          <Route
            path="/clients"
            element={
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyCustomersPage backTo="/" />
                </React.Suspense>
              </RequireAuth>
            }
          />
          <Route
            path="/designs"
            element={(
              <RequireAuth>
                <React.Suspense fallback={<LoadingFallback />}>
                  <LazyDesignTemplatesPage />
                </React.Suspense>
              </RequireAuth>
            )}
          />
          <Route
            path="/design-templates"
            element={<Navigate to="/designs" replace />}
          />
          <Route
            path="/design-editor/:templateId"
            element={<DesignEditorLegacyRedirect />}
          />
          <Route
            path="/photo-batch-editor"
            element={<Navigate to="/adminpanel/design-templates" replace />}
          />
          </Routes>
        </BrowserRouter>
      </ToastProvider>
    </QueryProvider>
  </ErrorBoundary>
);
