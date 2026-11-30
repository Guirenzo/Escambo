import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  GoogleSignupChallenge,
  GoogleSignupRequest,
  LoginRequest,
  MfaChallenge,
  MfaLoginRequest,
  PublicUser,
  RegisterRequest,
} from '@escambo/types';
import {
  ACCOUNT_STATUS_EVENT,
  api,
  EMAIL_UNVERIFIED_EVENT,
  getRefreshToken,
  getToken,
  isAccountStatus,
  isGoogleSignup,
  isMfaChallenge,
  SESSION_EXPIRED_EVENT,
  setSession,
} from './api';
import { disconnectSocket, getSocket } from './socket';
import { currentSubscription, lastDeviceEndpoint, rememberDeviceEndpoint } from './push';
import { browserBrazilZone } from './timezones';
import { AccountAccessProvider } from './account-access';

interface AuthState {
  user: PublicUser | null;
  loading: boolean;
  error: string | null;
  /**
   * Entra com e-mail e senha. Conta com verificação em duas etapas: devolve o pedido do segundo
   * fator e ainda não abre a sessão (ela sai de `loginMfa`); sem 2FA, entra e devolve null.
   */
  login: (input: LoginRequest) => Promise<MfaChallenge | null>;
  /** Segundo passo do login (RF-090): o erro fica com quem chama, que o mostra junto do campo. */
  loginMfa: (input: MfaLoginRequest) => Promise<void>;
  register: (input: RegisterRequest) => Promise<void>;
  /**
   * Entra com o código de uso único da volta do Google (RF-002). Conta com 2FA: devolve o pedido do
   * segundo fator (a sessão sai de `loginMfa`); conta Google sem conta no Escambo: devolve o
   * cadastro por concluir; senão, entra e devolve null. O erro fica com quem chama.
   */
  loginWithGoogle: (code: string) => Promise<MfaChallenge | GoogleSignupChallenge | null>;
  /** Conclui a conta nova que veio do Google (papel e aceite) e entra. O erro fica com quem chama. */
  completeGoogleSignup: (input: GoogleSignupRequest) => Promise<void>;
  logout: () => void;
  /** Recarrega o usuário da sessão (ex.: depois de confirmar o e-mail). */
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

// Provedor da sessão (envolve o app no main.tsx): guarda o usuário logado e entrega a todas
// as telas login, 2FA, Google, cadastro e logout pelo contexto. `generation` conta as trocas de
// sessão: resposta que chega depois de outra troca é descartada.
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const statusGeneration = useRef(0);
  const refreshingUser = useRef<Promise<void> | null>(null);

  // Relê o usuário (GET /api/auth/me). Chamadas juntas dividem a mesma busca; se a sessão mudou
  // no meio, descarta a resposta; se chegou um status novo no meio, mantém esse status.
  const refreshUser = useCallback(async (): Promise<void> => {
    if (!getToken() && !getRefreshToken()) return;
    if (refreshingUser.current) return refreshingUser.current;
    const session = generation.current;
    const status = statusGeneration.current;
    // A busca em si; fica em refreshingUser para quem chamar junto esperar a mesma.
    const request = (async () => {
      try {
        const next = await api.me();
        if (session !== generation.current || (!getToken() && !getRefreshToken())) return;
        setUser((current) =>
          status === statusGeneration.current || !current
            ? next
            : { ...next, status: current.status },
        );
      } catch {
        /* O client HTTP avisa quando a sessão realmente deixa de ser válida. */
      }
    })();
    refreshingUser.current = request;
    await request;
    if (refreshingUser.current === request) refreshingUser.current = null;
  }, []);

  // Sessão salva: valida (o client renova o access token sozinho se tiver vencido).
  useEffect(() => {
    if (!getToken() && !getRefreshToken()) {
      setLoading(false);
      return;
    }
    let mounted = true;
    const session = generation.current;
    api
      .me()
      .then((next) => {
        if (mounted && session === generation.current && (getToken() || getRefreshToken()))
          setUser(next);
      })
      .catch(() => {
        if (mounted && session === generation.current) setSession(null);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  // O client HTTP avisa quando a renovação falha (refresh token vencido/revogado).
  useEffect(() => {
    // Sessão acabou: descarta respostas em andamento, zera o usuário e desliga o socket.
    const onExpired = (): void => {
      generation.current += 1;
      refreshingUser.current = null;
      setUser(null);
      disconnectSocket();
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  // Cabeçalho HTTP e Socket.IO mantêm a tela coerente com a moderação sem derrubar suspensos.
  useEffect(() => {
    // Status novo da conta: banida apaga a sessão e sai; outro status só atualiza o usuário.
    const onStatus = (event: Event): void => {
      const status = (event as CustomEvent<unknown>).detail;
      if (!isAccountStatus(status) || (!getToken() && !getRefreshToken())) return;
      statusGeneration.current += 1;
      if (status === 'banned') {
        generation.current += 1;
        setSession(null);
        disconnectSocket();
        setUser(null);
      } else setUser((current) => (current ? { ...current, status } : current));
    };
    window.addEventListener(ACCOUNT_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(ACCOUNT_STATUS_EVENT, onStatus);
  }, []);

  // A API recusou uma ação por e-mail não confirmado (RF-006): a tela achava que estava confirmado
  // (sessão antiga), então passa a mostrar os avisos no lugar das ações críticas.
  useEffect(() => {
    // Marca o usuário como e-mail não confirmado (se a tela ainda o tinha como confirmado).
    const onUnverified = (): void => {
      if (!getToken() && !getRefreshToken()) return;
      setUser((current) =>
        current && current.emailVerified ? { ...current, emailVerified: false } : current,
      );
    };
    window.addEventListener(EMAIL_UNVERIFIED_EVENT, onUnverified);
    return () => window.removeEventListener(EMAIL_UNVERIFIED_EVENT, onUnverified);
  }, []);

  // Com usuário logado: ouve o status da conta pelo socket e relê o usuário ao voltar o foco,
  // quando a aba fica visível e a cada 30 s.
  const userId = user?.id;
  useEffect(() => {
    if (userId === undefined) return;
    const socket = getSocket();
    // Status vindo do socket (account:status): repassa como o mesmo evento do cabeçalho HTTP.
    const onStatus = (payload: { status?: unknown }): void => {
      if (isAccountStatus(payload?.status)) {
        window.dispatchEvent(new CustomEvent(ACCOUNT_STATUS_EVENT, { detail: payload.status }));
      }
    };
    // Relê o usuário só se a aba não está escondida.
    const refreshVisible = (): void => {
      if (document.visibilityState !== 'hidden') void refreshUser();
    };
    socket.on('account:status', onStatus);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    const timer = window.setInterval(refreshVisible, 30_000);
    return () => {
      socket.off('account:status', onStatus);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.clearInterval(timer);
    };
  }, [userId, refreshUser]);

  // Entra com e-mail e senha (api.login, POST /api/auth/login). Com 2FA devolve o pedido do
  // segundo fator; sem 2FA guarda os tokens, põe o usuário e devolve null. Erro: guarda e relança.
  async function login(input: LoginRequest): Promise<MfaChallenge | null> {
    const session = ++generation.current;
    refreshingUser.current = null;
    setError(null);
    try {
      const res = await api.login(input);
      if (session !== generation.current) return null;
      if (isMfaChallenge(res)) return res;
      setSession({ accessToken: res.accessToken, refreshToken: res.refreshToken });
      setUser(res.user);
      return null;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao entrar');
      throw e;
    }
  }

  /** Com o código certo, a sessão abre como no login sem 2FA. */
  async function loginMfa(input: MfaLoginRequest): Promise<void> {
    const session = ++generation.current;
    refreshingUser.current = null;
    const res = await api.loginMfa(input);
    if (session !== generation.current) return;
    setSession({ accessToken: res.accessToken, refreshToken: res.refreshToken });
    setUser(res.user);
  }

  // Troca o código da volta do Google (POST /api/auth/google/exchange). 2FA ou cadastro por
  // concluir voltam para a tela; senão guarda a sessão e o usuário e devolve null.
  async function loginWithGoogle(
    code: string,
  ): Promise<MfaChallenge | GoogleSignupChallenge | null> {
    const session = ++generation.current;
    refreshingUser.current = null;
    setError(null);
    const res = await api.googleExchange(code);
    if (session !== generation.current) return null;
    if (isMfaChallenge(res) || isGoogleSignup(res)) return res;
    setSession({ accessToken: res.accessToken, refreshToken: res.refreshToken });
    setUser(res.user);
    return null;
  }

  // Conclui a conta vinda do Google (POST /api/auth/google/signup), com o fuso do aparelho,
  // e já entra com a sessão que voltou.
  async function completeGoogleSignup(input: GoogleSignupRequest): Promise<void> {
    const session = ++generation.current;
    refreshingUser.current = null;
    // O fuso do aparelho vai junto (ADR 51), como no cadastro com senha.
    const timezone = input.timezone ?? browserBrazilZone() ?? undefined;
    const res = await api.googleSignup(timezone ? { ...input, timezone } : input);
    if (session !== generation.current) return;
    setSession({ accessToken: res.accessToken, refreshToken: res.refreshToken });
    setUser(res.user);
  }

  // Cadastra (POST /api/auth/register) com o fuso do aparelho e em seguida faz o login com o
  // mesmo e-mail e senha. Erro: guarda a mensagem e relança.
  async function register(input: RegisterRequest): Promise<void> {
    setError(null);
    try {
      // O fuso do aparelho vai junto (ADR 51): a conta já nasce no relógio de quem se cadastra.
      const timezone = input.timezone ?? browserBrazilZone() ?? undefined;
      // O aceite vai no próprio cadastro e a API grava o consentimento na versão vigente (ADR 54):
      // toda conta nasce com a trilha, sem depender de uma segunda requisição do cliente.
      await api.register(timezone ? { ...input, timezone } : input);
      await login({ email: input.email, password: input.password });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erro ao cadastrar');
      throw e;
    }
  }

  /** Sai: revoga o refresh token no servidor (melhor esforço) e limpa a sessão local. */
  function logout(): void {
    generation.current += 1;
    refreshingUser.current = null;
    const refreshToken = getRefreshToken();
    // Sair desliga os avisos deste aparelho (ADR 52): o pedido sai antes de a sessão ser apagada,
    // e a assinatura do navegador cai junto para o aparelho não receber aviso de conta nenhuma.
    const pushEndpoint = lastDeviceEndpoint();
    if (pushEndpoint) void api.pushUnsubscribe(pushEndpoint).catch(() => undefined);
    rememberDeviceEndpoint(null);
    void currentSubscription()
      .then((sub) => sub?.unsubscribe())
      .catch(() => undefined);
    if (refreshToken) void api.logout(refreshToken).catch(() => undefined);
    setSession(null);
    disconnectSocket();
    setUser(null);
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        error,
        login,
        loginMfa,
        register,
        loginWithGoogle,
        completeGoogleSignup,
        logout,
        refreshUser,
      }}
    >
      <AccountAccessProvider status={user?.status}>{children}</AccountAccessProvider>
    </AuthContext.Provider>
  );
}

// Hook que as telas usam para ler a sessão (user, login, logout...). Fora do AuthProvider dá erro.
export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth deve ser usado dentro de <AuthProvider>');
  return ctx;
}
