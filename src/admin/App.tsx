/**
 * @file Admin application bootstrap and session lifecycle.
 * Resolves the server's authentication capabilities, recovers expired sessions, and renders
 * the workspace only after the current server's authentication policy has been satisfied.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import AdminShell from './components/AdminShell';
import Shell from './components/Shell';
import { GlobalAlertProvider } from './components/GlobalAlert';
import { ConfirmProvider } from './components/ConfirmDialog';
import { UpdateCheckProvider } from './components/UpdateCheckContext';
import LoginView from './features/LoginView';
import WelcomeView from './features/WelcomeView';
import TransitionView from './features/TransitionView';
import { ServerControlProvider } from './components/ServerControl';
import { ADMIN_TABS } from './tabsConfig';
import { canStartOidcLogin, consumeOidcLoginError, fetchAdminSession, getLastAdminUsername, loginAdmin, logoutAdmin, setupAdmin, startOidcLogin } from './services/auth';
import type { AdminSession, OidcLoginError } from './services/auth';
import { fetchStatus } from './services/statusApi';
import { HttpError } from './services/http';
import { restartServer } from './services/setupApi';
import { setApiBase } from './config/apiConfig';
import type { StatusResponse } from './types/api';

type Mode = 'welcome' | 'login' | 'shell' | 'transition';

const TAB_STORAGE_KEY = 'lox.admin.activeTab';

function readStoredTab(): string {
  const fallback = ADMIN_TABS[0]?.key ?? '';
  if (typeof window === 'undefined') return fallback;
  const stored = window.localStorage.getItem(TAB_STORAGE_KEY);
  if (stored && ADMIN_TABS.some((t) => t.key === stored)) return stored;
  return fallback;
}

type AppRootProps = {
  // Switch to a different audioserver's API base. Bumps the remount key in App so the whole tree
  // re-bootstraps in place against the new server (no full page reload).
  onSwitchServer: (base: string) => void;
};

/** Coordinate authentication capability discovery, session state, and the admin UI lifecycle. */
function AppRoot({ onSwitchServer }: AppRootProps): JSX.Element {
  const { t } = useTranslation();
  const [session, setSession] = React.useState<AdminSession | null>(null);
  const [authChecking, setAuthChecking] = React.useState(false);
  const [authSubmitting, setAuthSubmitting] = React.useState(false);
  const [authError, setAuthError] = React.useState<string | null>(null);
  const [oidcError, setOidcError] = React.useState<OidcLoginError | null>(null);
  // Consume the provider callback's allowlisted error once, removing it from the visible URL.
  React.useEffect(() => {
    const error = consumeOidcLoginError();
    if (error) setOidcError(error);
  }, []);
  const [authNotice, setAuthNotice] = React.useState<string | null>(null);
  const [forceLogin, setForceLogin] = React.useState(false);
  const [signingOut, setSigningOut] = React.useState(false);
  const signedOut = React.useRef(false);
  const recheckOnRecovery = React.useRef(false);
  const [sessionCheckRevision, setSessionCheckRevision] = React.useState(0);
  const [apiStatus, setApiStatus] = React.useState<StatusResponse | null>(null);
  // Non-null while the server is bouncing and the interstitial should hold: a
  // config wipe ('reset') or an in-place deployment-mode switch ('switch').
  const [transition, setTransition] = React.useState<'reset' | 'switch' | null>(null);
  const [tabKey, setTabKey] = React.useState<string>(() => readStoredTab());
  const [tabPulse, setTabPulse] = React.useState(false);

  const isAuthenticated = Boolean(session);
  // Auth is required once a local admin account exists (created at first-run), and on a
  // server connected to a Miniserver, whose Loxone users log in with their Miniserver
  // credentials. The server says which as loginRequired; an older server only sends
  // hasAdminUser.
  const requiresLogin =
    forceLogin || apiStatus?.loginRequired === true || apiStatus?.hasAdminUser === true;

  const pendingStatusRefresh = React.useRef<Promise<StatusResponse | null> | null>(null);
  /** Coalesce concurrent status refreshes and stale-cookie revocation into one transaction. */
  const refreshApiStatus = React.useCallback((): Promise<StatusResponse | null> => {
    if (pendingStatusRefresh.current) return pendingStatusRefresh.current;
    const pending = (async (): Promise<StatusResponse | null> => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 2500);
      try {
        // A stale HttpOnly cookie can survive a server restart. Revoke it and repeat
        // capability discovery instead of losing the OIDC login method on the first 401.
        let status: StatusResponse;
        try {
          status = await fetchStatus(controller.signal, true);
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 401) throw error;
          setSession(null);
          setForceLogin(true);
          await logoutAdmin(controller.signal);
          status = await fetchStatus(controller.signal, true);
        }
        setApiStatus(status);
        if (status.paired === false && !signedOut.current) setForceLogin(false);
        if (recheckOnRecovery.current && !signedOut.current) {
          recheckOnRecovery.current = false;
          setSessionCheckRevision((revision) => revision + 1);
        }
        return status;
      } catch {
        // Fail closed on an unavailable server rather than restoring an old workspace.
        recheckOnRecovery.current = !signedOut.current;
        setApiStatus(null);
        setSession(null);
        setForceLogin(true);
        return null;
      } finally {
        window.clearTimeout(timer);
      }
    })();
    pendingStatusRefresh.current = pending;
    void pending.finally(() => {
      if (pendingStatusRefresh.current === pending) pendingStatusRefresh.current = null;
    });
    return pending;
  }, []);

  React.useEffect(() => {
    void refreshApiStatus();
  }, [refreshApiStatus]);

  React.useEffect(() => {
    if (apiStatus && apiStatus.paired !== false) return;
    const interval = window.setInterval(() => {
      void refreshApiStatus();
    }, 5000);
    return () => window.clearInterval(interval);
  }, [apiStatus?.paired, refreshApiStatus]);

  React.useEffect(() => {
    if (!requiresLogin || signedOut.current) {
      setAuthChecking(false);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    setAuthChecking(true);
    fetchAdminSession(controller.signal)
      .then((next) => {
        if (cancelled || signedOut.current) return;
        setSession(next);
        // Same reason as after an explicit login: the first /info read was
        // unauthenticated and carries only the screen-choosing flags.
        if (next) void refreshApiStatus();
      })
      .catch(() => {
        if (cancelled || signedOut.current) return;
        recheckOnRecovery.current = true;
        setSession(null);
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (cancelled) return;
        setAuthChecking(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [requiresLogin, refreshApiStatus, sessionCheckRevision]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const resetAuth = () => {
      setSession(null);
      setAuthError(null);
      setAuthNotice('Reauthentication required after server restart.');
      setForceLogin(true);
      recheckOnRecovery.current = !signedOut.current;
      void refreshApiStatus();
    };
    window.addEventListener('lox:auth-reset', resetAuth);
    return () => window.removeEventListener('lox:auth-reset', resetAuth);
  }, [refreshApiStatus]);

  React.useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(TAB_STORAGE_KEY, tabKey);
    }
  }, [tabKey]);

  // First-run: create the local admin account and log straight in, then refresh so
  // the view resolves to the shell. No restart — it just writes config + a session.
  const createAdmin = React.useCallback(
    async (username: string, password: string) => {
      const nextSession = await setupAdmin(username, password);
      signedOut.current = false;
      setSession(nextSession);
      await refreshApiStatus();
    },
    [refreshApiStatus],
  );

  const resetServer = React.useCallback(async () => {
    // The config was just cleared (SetupView). Bounce the server so the gate
    // re-evaluates against fresh config (Loxone off, unpaired) and show the
    // interstitial until it answers again — then computedMode lands on 'welcome'
    // without a manual browser refresh, and no Miniserver can re-pair meanwhile.
    setTransition('reset');
    try {
      await restartServer();
    } catch {
      // The wipe already landed; a manual restart would still bring it back clean.
    }
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
      if (await refreshApiStatus()) break;
    }
    setTransition(null);
  }, [refreshApiStatus]);

  const handleLogin = React.useCallback(async ({ username, password }: { username: string; password: string }) => {
    setAuthError(null);
    setOidcError(null);
    setAuthSubmitting(true);
    const startedAt = Date.now();
    try {
      const nextSession = await loginAdmin(username, password);
      // Keep the validating state visible for at least 700ms so the card-glow
      // and button spinner read as a deliberate confirmation step, even when
      // the API resolves faster than the eye can follow.
      const elapsed = Date.now() - startedAt;
      if (elapsed < 700) {
        await new Promise((resolve) => window.setTimeout(resolve, 700 - elapsed));
      }
      signedOut.current = false;
      setSession(nextSession);
      setAuthNotice(null);
      setForceLogin(false);
      // Re-read status now that we have a session: /info answers an anonymous caller
      // with only the flags that decide which screen to show, so everything else
      // (the server name, versions, package inventory) arrives on this second read.
      await refreshApiStatus();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to sign in. Try again.');
    } finally {
      setAuthSubmitting(false);
    }
  }, [refreshApiStatus]);

  /** Lock the workspace immediately and report success only after bounded server-side revocation. */
  const handleSignOut = React.useCallback(async () => {
    if (signedOut.current) return;
    signedOut.current = true;
    recheckOnRecovery.current = false;
    setSigningOut(true);
    setSession(null);
    setAuthError(null);
    setAuthNotice(null);
    setForceLogin(true);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      await logoutAdmin(controller.signal);
    } catch {
      setAuthNotice(t('login.logoutUnconfirmed'));
    } finally {
      window.clearTimeout(timer);
      setSigningOut(false);
    }
  }, [t]);

  const handleTabChange = React.useCallback(
    (next: string) => {
      if (next === tabKey) return;
      setTabKey(next);
      setTabPulse((prev) => !prev);
    },
    [tabKey],
  );

  const computedMode: Mode = (() => {
    // A server bounce is in flight (wipe or Loxone connect/disconnect): hold the
    // interstitial over everything (including the transient null status) until it settles.
    if (signingOut || signedOut.current) return 'login';
    if (transition) return 'transition';
    // First-run: the minimal welcome intro until it's dismissed. There is no
    // deployment-mode fork — Loxone is connected later from the Players screen, and
    // its pairing wait lives in that modal (no top-level pairing view).
    // SSO can bootstrap a fresh server without an anonymous create-admin form.
    if (apiStatus && apiStatus.setupComplete === false && !apiStatus.oidcEnabled) return 'welcome';
    // Never use a previous workspace flag as evidence of a current authenticated session.
    if (apiStatus == null) return 'login';
    if (requiresLogin && !isAuthenticated) return 'login';
    return 'shell';
  })();

  // The view rendered on screen lags the computed mode briefly so the outgoing
  // panel gets a chance to play its leave animation (fade + blur + transform)
  // before unmounting. Body classes follow `computedMode` immediately so the
  // ambient glow and success-pulse react to the new destination right away.
  const [displayedMode, setDisplayedMode] = React.useState<Mode>(computedMode);
  const [isLeaving, setIsLeaving] = React.useState(false);

  React.useEffect(() => {
    if (computedMode === displayedMode) {
      // If a leave timer was running because mode briefly flipped away, clear
      // the leaving flag now that we're back where we started.
      if (isLeaving) setIsLeaving(false);
      return;
    }
    setIsLeaving(true);
    const timer = window.setTimeout(() => {
      setDisplayedMode(computedMode);
      setIsLeaving(false);
    }, 420);
    return () => window.clearTimeout(timer);
  }, [computedMode, displayedMode, isLeaving]);

  // Body class drives the CSS transitions (hero shrink, ambient tint, success
  // pulses) per mode. The is-success class stays on once the user is signed in —
  // workspace is layered on top of it.
  React.useEffect(() => {
    if (typeof document === 'undefined') return;
    const body = document.body;
    // Pairing now happens inside the Players Loxone modal (no top-level pairing view).
    body.classList.remove('is-unpaired');
    body.classList.toggle('is-success', computedMode === 'shell');
    body.classList.toggle('is-workspace', computedMode === 'shell');
    try {
      if (computedMode === 'shell') {
        sessionStorage.setItem('lox-admin-workspace', '1');
      } else {
        sessionStorage.removeItem('lox-admin-workspace');
      }
    } catch (_) {
      /* sessionStorage may be unavailable */
    }
  }, [computedMode]);

  // The ambient light follows the tab — the site's "light travels" idea at
  // console scale. theme.css maps the hue per data-tab; body::before already
  // transitions its background, so the temperature glides.
  React.useEffect(() => {
    if (typeof document === 'undefined') return;
    if (computedMode === 'shell') {
      document.body.dataset.tab = tabKey;
    } else {
      delete document.body.dataset.tab;
    }
  }, [computedMode, tabKey]);

  // Cards answer the hand that reaches for them: one delegated listener feeds
  // --mx/--my to whichever spotlight surface the pointer is over (see the
  // spotlight block in theme.css). Hover-capable pointers only.
  React.useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia('(hover: hover)').matches) return;
    const SELECTOR = '.section-card, .zones-card, .zones-device, .source-card, .share-card, .setup-section';
    const onMove = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const card = target?.closest<HTMLElement>(SELECTOR);
      if (!card) return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${event.clientX - rect.left}px`);
      card.style.setProperty('--my', `${event.clientY - rect.top}px`);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, []);

  // no-intro is a one-way switch for the current page load. We deliberately do
  // not remove it — removing the class would let the animation: ... declarations
  // re-apply and the intro would fire late. A fresh navigation (next page load)
  // is what resets it: if the user is no longer in workspace, the inline script
  // in index.html simply won't add the class.

  // Do not keep privileged controls mounted for the exit animation after session loss.
  const mode = displayedMode === 'shell' && computedMode !== 'shell' ? computedMode : displayedMode;

  let mainContent: JSX.Element;
  const shellTabs = mode === 'shell' ? ADMIN_TABS : undefined;
  const shellActiveTab = mode === 'shell' ? tabKey : undefined;
  const shellOnTabChange = mode === 'shell' ? handleTabChange : undefined;
  const shellOnSignOut = mode === 'shell' && isAuthenticated ? handleSignOut : undefined;

  if (mode === 'transition') {
    mainContent = <TransitionView reason={transition ?? 'reset'} />;
  } else if (mode === 'welcome') {
    mainContent = <WelcomeView onCreateAdmin={createAdmin} isLeaving={isLeaving} />;
  } else if (mode === 'login') {
    mainContent = (
      <LoginView
        initialUsername={getLastAdminUsername()}
        submitting={authSubmitting || authChecking || signingOut}
        notice={authNotice}
        error={authError}
        oidcEnabled={apiStatus?.oidcEnabled === true}
        oidcError={oidcError}
        onOidcLogin={canStartOidcLogin() ? startOidcLogin : undefined}
        localLoginAvailable={!apiStatus?.oidcEnabled || !!apiStatus.hasAdminUser || !!apiStatus.paired}
        onSubmit={handleLogin}
        onSwitchServer={onSwitchServer}
        isLeaving={isLeaving}
      />
    );
  } else {
    mainContent = <AdminShell tabs={ADMIN_TABS} activeTab={tabKey} tabPulse={tabPulse} />;
  }

  return (
    <GlobalAlertProvider>
      <ConfirmProvider>
        <UpdateCheckProvider status={apiStatus} enabled={mode === 'shell'}>
          <ServerControlProvider value={{ resetServer }}>
            <Shell
              apiStatus={apiStatus}
              tabs={shellTabs}
              activeTab={shellActiveTab}
              onTabChange={shellOnTabChange}
              currentUserName={session?.username}
              onSignOut={shellOnSignOut}
              onSwitchServer={onSwitchServer}
            >
              {mainContent}
            </Shell>
          </ServerControlProvider>
        </UpdateCheckProvider>
      </ConfirmProvider>
    </GlobalAlertProvider>
  );
}

export function App(): JSX.Element {
  // Remount key: switching audioserver bumps it so the entire AppRoot tree unmounts and
  // re-bootstraps against the now-active API base — a clean re-init without a browser reload.
  const [serverEpoch, setServerEpoch] = React.useState(0);

  const handleSwitchServer = React.useCallback((base: string) => {
    setApiBase(base);
    setServerEpoch((epoch) => epoch + 1);
  }, []);

  return <AppRoot key={serverEpoch} onSwitchServer={handleSwitchServer} />;
}
