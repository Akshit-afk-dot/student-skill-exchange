import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import {
  ApiError,
  clearTokens,
  getRefreshToken,
  loadTokens,
  saveTokens,
  setSignOutHandler,
} from '../api/client';
import { auth as authApi } from '../api/endpoints';
import { connectSocket, disconnectSocket } from '../api/socket';
import { unregisterForPush } from '../notifications/device';
import { prefs } from '../utils/prefs';
import type { SelfUser } from '../types';

interface AuthState {
  user: SelfUser | null;
  /** True until the stored session has been checked, so no screen flashes first. */
  initialising: boolean;
  signIn(email: string, password: string): Promise<void>;
  signInWithGoogle(idToken: string): Promise<void>;
  register(input: {
    name: string;
    email: string;
    password: string;
    college?: string;
    department?: string;
    year?: number;
    acceptTerms?: boolean;
  }): Promise<void>;
  signOut(): Promise<void>;
  refreshUser(): Promise<void>;
  setUser(user: SelfUser): void;
}

const AuthContext = createContext<AuthState | null>(null);

const SAVED_USER_KEY = 'sse.user';

/** The account saved at the last launch, if any. */
async function loadSavedUser(): Promise<SelfUser | null> {
  try {
    const raw = await prefs.get(SAVED_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SelfUser;
    return parsed && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SelfUser | null>(null);
  const [initialising, setInitialising] = useState(true);

  const endSession = useCallback(async () => {
    disconnectSocket();
    await clearTokens();
    setUser(null);
  }, []);

  // The api client calls this when a refresh fails, so an unrecoverable session drops
  // straight back to the sign-in screen.
  useEffect(() => {
    setSignOutHandler(() => {
      void endSession();
    });
  }, [endSession]);

  // Restore a stored session on cold start.
  //
  // The app opens straight away with the account it saved last time, then checks with the
  // server in the background. Waiting for the server first made every launch as slow as
  // the server: the free host sleeps after 15 minutes and takes 30 to 50 seconds to wake.
  // Only the server saying the session is invalid signs the student out. A slow, waking
  // or unreachable server is not proof of that.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      const [{ access }, saved] = await Promise.all([loadTokens(), loadSavedUser()]);
      if (!access) {
        if (!cancelled) setInitialising(false);
        return;
      }

      if (saved && !cancelled) {
        setUser(saved);
        setInitialising(false);
        connectSocket();
      }

      // A waking server can take a while, so a first attempt that fails is retried
      // before giving up. With a saved account this all happens behind the open app.
      for (const wait of [0, 3_000, 8_000, 15_000]) {
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        if (cancelled) return;
        try {
          const { user: me } = await authApi.me();
          if (cancelled) return;
          setUser(me);
          if (!saved) connectSocket();
          break;
        } catch (err) {
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            // The session really is over. (The client has already tried to refresh it.)
            if (!cancelled) await endSession();
            break;
          }
          // Asleep, offline or erroring: keep the session and try again.
        }
      }
      if (!cancelled) setInitialising(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [endSession]);

  // The account is saved on the phone whenever it changes, so the next launch can open
  // with it immediately.
  // Not while starting up: the empty first render would wipe the saved copy before it is read.
  useEffect(() => {
    if (initialising) return;
    void prefs.set(SAVED_USER_KEY, user ? JSON.stringify(user) : '');
  }, [user, initialising]);

  // Callers must await this: it persists the tokens before reporting success, so the
  // caller's try/catch sees a failed keystore write rather than letting it escape as an
  // unhandled rejection with the form showing no error.
  const applyAuth = useCallback(
    async (payload: { user: SelfUser; tokens: { accessToken: string; refreshToken: string } }) => {
      await saveTokens(payload.tokens.accessToken, payload.tokens.refreshToken);
      setUser(payload.user);
      connectSocket();
    },
    [],
  );

  const signIn = useCallback(
    async (email: string, password: string) => {
      await applyAuth(await authApi.login(email, password));
    },
    [applyAuth],
  );

  const signInWithGoogle = useCallback(
    async (idToken: string) => {
      await applyAuth(await authApi.google(idToken));
    },
    [applyAuth],
  );

  const register = useCallback(
    async (input: Parameters<AuthState['register']>[0]) => {
      await applyAuth(await authApi.register(input));
    },
    [applyAuth],
  );

  const signOut = useCallback(async () => {
    // First, while this session can still prove who it is: this phone stops receiving
    // the student's notifications, so the next person to use it never sees them.
    await unregisterForPush().catch(() => undefined);
    const refresh = getRefreshToken();
    if (refresh) {
      // Best effort — the local session is cleared whether or not the server hears us.
      await authApi.logout(refresh).catch(() => undefined);
    }
    await endSession();
  }, [endSession]);

  const refreshUser = useCallback(async () => {
    try {
      const { user: me } = await authApi.me();
      setUser(me);
    } catch {
      // Leave the cached user in place; a transient failure should not blank the UI.
    }
  }, []);

  // Coming back to the app is usually when a student has just tapped the link in their
  // verification email, so pick up the new state rather than keep a stale banner.
  const signedIn = user !== null;
  useEffect(() => {
    if (!signedIn) return;
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void refreshUser();
    });
    return () => subscription.remove();
  }, [signedIn, refreshUser]);

  const value = useMemo<AuthState>(
    () => ({
      user,
      initialising,
      signIn,
      signInWithGoogle,
      register,
      signOut,
      refreshUser,
      setUser,
    }),
    [user, initialising, signIn, signInWithGoogle, register, signOut, refreshUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
