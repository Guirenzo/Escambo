import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { MfaChallenge } from '@escambo/types';
import { Button, Field, Input, Select } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { isValidCnpj } from '../../lib/documents';
import { errorMessage } from '../../lib/errors';
import { googleFailureMessage } from '../../lib/google';
import { normalizeRecoveryCode, normalizeTotp } from '../../lib/mfa';
import { usePageTitle } from '../../lib/title';
import { AuthPanel, MintSticker } from './AuthPanel';
import { GoogleButton } from './GoogleButton';
import './auth.css';
import { BrandMark } from '../../components/BrandMark';

/**
 * Passo 2 do login numa conta com verificação em duas etapas (RF-090): a senha (ou o Google,
 * RF-002) já foi conferida e falta o código do app autenticador, ou um de recuperação para quem
 * está sem o celular. Sem `email` (a volta do Google), diz que a entrada é pela conta Google.
 */
export function MfaStep({
  email,
  challenge,
  onBack,
  onExpired,
}: {
  email: string | null;
  challenge: MfaChallenge;
  onBack: () => void;
  onExpired: () => void;
}) {
  const { loginMfa } = useAuth();
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const hintId = useId();
  const errorId = useId();

  // O passo toma o lugar do formulário da senha (e trocar o tipo de código troca o campo): o foco
  // vai para o campo novo, que é o que a pessoa precisa preencher.
  useEffect(() => {
    inputRef.current?.focus();
  }, [recovery]);

  // Mostra o erro e devolve o foco ao campo; onField marca o próprio campo como inválido.
  function fail(message: string, onField: boolean): void {
    setError(message);
    setInvalid(onField);
    inputRef.current?.focus();
  }

  // Alterna entre o código do app e o código de recuperação, limpando o campo e o erro.
  function toggle(): void {
    setRecovery((r) => !r);
    setCode('');
    setError(null);
    setInvalid(false);
  }

  // Clique em "Confirmar": confere o formato do código no navegador e manda para
  // POST /api/auth/login/mfa (via loginMfa). Certo, a sessão abre; pedido vencido chama onExpired.
  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const value = recovery ? normalizeRecoveryCode(code) : normalizeTotp(code);
    if (!value) {
      return fail(
        recovery
          ? 'Digite o código de recuperação inteiro, no formato XXXX-XXXX.'
          : 'Digite os 6 dígitos que o app mostra agora.',
        true,
      );
    }
    setLoading(true);
    setError(null);
    setInvalid(false);
    try {
      await loginMfa({ mfaToken: challenge.mfaToken, code: value });
    } catch (er) {
      setLoading(false);
      const kind = (er as { code?: unknown } | null)?.code;
      // O pedido do segundo fator venceu (vale alguns minutos): recomeça pela senha, com o aviso.
      if (kind === 'invalid_mfa_token') return onExpired();
      fail(
        errorMessage(er, 'Não foi possível entrar. Tente de novo.'),
        kind === 'invalid_mfa_code',
      );
    }
  }

  return (
    <form className="au-card" onSubmit={(e) => void submit(e)} aria-labelledby={titleId}>
      <h1 id={titleId} className="au-title">
        Verificação em duas etapas
      </h1>
      <p className="au-sub">
        {email ? (
          <>
            Entrando como <strong className="email-addr">{email}</strong>.
          </>
        ) : (
          'Entrando com a sua conta Google.'
        )}
      </p>
      <Field label={recovery ? 'Código de recuperação' : 'Código do app autenticador'}>
        <input
          key={recovery ? 'recuperacao' : 'app'}
          ref={inputRef}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          required
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          autoCapitalize={recovery ? 'characters' : 'off'}
          spellCheck={false}
          maxLength={recovery ? 11 : 7}
          placeholder={recovery ? 'XXXX-XXXX' : '123456'}
          aria-invalid={invalid}
          aria-describedby={error ? `${hintId} ${errorId}` : hintId}
        />
      </Field>
      <p className="muted tiny" id={hintId}>
        {recovery
          ? 'Um dos códigos que você guardou ao ativar a verificação. Cada um vale uma vez só.'
          : 'Abra o app autenticador no celular e digite o código de 6 dígitos da conta Escambo.'}
      </p>
      {error && (
        <p className="error" id={errorId} role="alert">
          {error}
        </p>
      )}
      <Button type="submit" disabled={loading} className="full au-submit">
        {loading ? '…' : 'Confirmar'}
      </Button>
      <p className="muted tiny center">
        <button type="button" className="link mfa-link" onClick={toggle}>
          {recovery ? 'Usar o código do app' : 'Usar um código de recuperação'}
        </button>
      </p>
      <p className="muted tiny center">
        <button type="button" className="link mfa-link" onClick={onBack}>
          Voltar
        </button>
      </p>
    </form>
  );
}

export type AuthMode = 'login' | 'register';
export type SignupRole = 'client' | 'freelancer' | 'company';

/** O papel na faixa da figurinha de quem está criando a conta. */
const MINT_LABEL: Record<SignupRole, string> = {
  client: 'Cliente',
  freelancer: 'Freelancer',
  company: 'Empresa',
};

export const CNPJ_HINT =
  'Com ou sem pontos, barra e hífen. Vale também o CNPJ com letras (alfanumérico).';
export const CNPJ_INVALID =
  'CNPJ inválido: confira os 14 caracteres e os dois dígitos verificadores.';

/**
 * Entrar e criar conta no mesmo formulário. /login abre em "Entrar"; /cadastro, em "Criar conta",
 * com o "Eu sou" já escolhido por ?perfil= (ver App). Trocar de modo troca o endereço junto (sem
 * empilhar no histórico e guardando para onde voltar depois), e o título da aba acompanha.
 */
export function LoginForm({
  initialMode = 'login',
  initialRole = 'client',
}: {
  initialMode?: AuthMode;
  initialRole?: SignupRole;
} = {}) {
  const { login, register, error } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [mode, setMode] = useState<AuthMode>(initialMode);
  usePageTitle(mode === 'login' ? 'Entrar' : 'Criar conta');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<SignupRole>(initialRole);
  // Conta de empresa (RF-018): razão social, nome fantasia e CNPJ já no cadastro.
  const [legalName, setLegalName] = useState('');
  const [tradeName, setTradeName] = useState('');
  const [cnpj, setCnpj] = useState('');
  const [cnpjError, setCnpjError] = useState<string | null>(null);
  const cnpjRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [accepted, setAccepted] = useState(false);
  /** Senha certa numa conta com 2FA: o passo 2 toma o lugar do formulário. */
  const [challenge, setChallenge] = useState<MfaChallenge | null>(null);
  /**
   * Aviso ao voltar do passo 2 sem entrar (o pedido do código venceu), ou da volta do Google que
   * não entrou (/login?google=motivo, RF-002).
   */
  const [notice, setNotice] = useState<string | null>(() =>
    googleFailureMessage(new URLSearchParams(location.search).get('google')),
  );
  const [focusPassword, setFocusPassword] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);

  // O motivo da volta do Google já virou aviso: sai do endereço (recarregar não o repete).
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has('google')) return;
    params.delete('google');
    const search = params.toString();
    navigate(`${location.pathname}${search ? `?${search}` : ''}`, {
      replace: true,
      state: location.state,
    });
  }, [location.pathname, location.search, location.state, navigate]);

  // De volta do passo 2, o e-mail continua preenchido: o foco vai para a senha.
  useEffect(() => {
    if (!focusPassword || challenge) return;
    passwordRef.current?.focus();
    setFocusPassword(false);
  }, [focusPassword, challenge]);

  // Enviar o formulário. Entrar: POST /api/auth/login; conta com 2FA abre o passo 2 (MfaStep).
  // Criar conta: POST /api/auth/register (empresa leva razão social, fantasia e CNPJ) e entra.
  // O erro da API aparece pelo contexto de auth (error).
  async function handleSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setLoading(true);
    setNotice(null);
    try {
      if (mode === 'login') {
        const next = await login({ email, password });
        if (next) setChallenge(next);
      } else if (role === 'company') {
        // O CNPJ errado avisa no campo, sem ir à API (que confere de novo).
        if (!isValidCnpj(cnpj)) {
          setCnpjError(CNPJ_INVALID);
          cnpjRef.current?.focus();
          return;
        }
        await register({
          email,
          password,
          role,
          company: { legalName: legalName.trim(), tradeName: tradeName.trim(), cnpj },
          legalAccepted: true,
        });
      } else await register({ email, password, role, legalAccepted: true });
    } catch {
      /* erro exibido pelo contexto */
    } finally {
      setLoading(false);
    }
  }

  // Troca entre Entrar e Criar conta e troca o endereço junto (/login ou /cadastro), sem empilhar
  // no histórico.
  function switchMode(next: AuthMode): void {
    setMode(next);
    const path = next === 'login' ? '/login' : '/cadastro';
    if (location.pathname !== path) navigate(path, { replace: true, state: location.state });
  }

  /** Sai do passo 2: a senha é pedida de novo (o pedido do código não vale mais para nada). */
  function leaveMfa(message: string | null): void {
    setChallenge(null);
    setPassword('');
    setNotice(message);
    setFocusPassword(true);
  }

  return (
    <main className="au">
      <div className="au-side">
        <div className="au-top">
          <Link to="/" className="brand au-brand">
            <BrandMark />
            <span className="brand-name">Escambo</span>
          </Link>
        </div>
        <div className="au-body">
          {challenge ? (
            <MfaStep
              email={email}
              challenge={challenge}
              onBack={() => leaveMfa(null)}
              onExpired={() =>
                leaveMfa('O tempo para digitar o código acabou. Entre de novo com a sua senha.')
              }
            />
          ) : (
            <form className="au-card" onSubmit={handleSubmit}>
              <MintSticker email={email} label={mode === 'login' ? 'De volta' : MINT_LABEL[role]} />
              {/* Os dois modos são botões de alternância: o estado sai em aria-pressed, não só na cor. */}
              <div className="au-switch" role="group" aria-label="Entrar ou criar conta">
                <button
                  type="button"
                  className={mode === 'login' ? 'active' : ''}
                  aria-pressed={mode === 'login'}
                  onClick={() => switchMode('login')}
                >
                  Entrar
                </button>
                <button
                  type="button"
                  className={mode === 'register' ? 'active' : ''}
                  aria-pressed={mode === 'register'}
                  onClick={() => switchMode('register')}
                >
                  Criar conta
                </button>
              </div>
              <div className="au-head">
                <h1 className="au-title">
                  {mode === 'login' ? 'Bem-vindo de volta' : 'Crie sua conta'}
                </h1>
                <p className="au-sub">
                  {mode === 'login'
                    ? 'Entre para contratar, trocar e acompanhar as suas contratações.'
                    : 'É grátis. Com a mesma conta você contrata e oferece serviços.'}
                </p>
              </div>
              <Field label="E-mail">
                <Input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  placeholder="voce@exemplo.com"
                  autoComplete="email"
                />
              </Field>
              <Field label="Senha">
                <input
                  ref={passwordRef}
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  placeholder="••••••••"
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                />
              </Field>
              {mode === 'register' && (
                <Field label="Eu sou">
                  <Select value={role} onChange={(e) => setRole(e.target.value as SignupRole)}>
                    <option value="client">Cliente — quero contratar</option>
                    <option value="freelancer">Freelancer — quero oferecer</option>
                    <option value="company">Empresa — quero contratar</option>
                  </Select>
                </Field>
              )}
              {mode === 'register' && role === 'company' && (
                <fieldset className="au-company" data-testid="signup-company">
                  <legend>Dados da empresa</legend>
                  <Field label="Razão social">
                    <Input
                      value={legalName}
                      onChange={(e) => setLegalName(e.target.value)}
                      required
                      minLength={2}
                      maxLength={150}
                      autoComplete="organization"
                    />
                  </Field>
                  <Field label="Nome fantasia">
                    <Input
                      value={tradeName}
                      onChange={(e) => setTradeName(e.target.value)}
                      required
                      minLength={2}
                      maxLength={150}
                      aria-describedby="signup-trade-hint"
                    />
                  </Field>
                  <p className="muted tiny" id="signup-trade-hint">
                    É o nome que os freelancers veem.
                  </p>
                  <Field label="CNPJ">
                    <input
                      ref={cnpjRef}
                      value={cnpj}
                      onChange={(e) => {
                        setCnpj(e.target.value);
                        setCnpjError(null);
                      }}
                      required
                      maxLength={18}
                      autoCapitalize="characters"
                      spellCheck={false}
                      placeholder="12.ABC.345/01DE-35"
                      aria-invalid={cnpjError !== null}
                      aria-describedby={
                        cnpjError ? 'signup-cnpj-erro signup-cnpj-hint' : 'signup-cnpj-hint'
                      }
                    />
                  </Field>
                  <p className="muted tiny" id="signup-cnpj-hint">
                    {CNPJ_HINT}
                  </p>
                  {cnpjError && (
                    <p className="error" id="signup-cnpj-erro" role="alert">
                      {cnpjError}
                    </p>
                  )}
                </fieldset>
              )}
              {mode === 'register' && (
                <label className="consent">
                  <input
                    type="checkbox"
                    checked={accepted}
                    onChange={(e) => setAccepted(e.target.checked)}
                    required
                  />
                  <span>
                    Li e aceito os{' '}
                    <a href="/termos" target="_blank" rel="noreferrer">
                      Termos de Uso
                    </a>{' '}
                    e a{' '}
                    <a href="/privacidade" target="_blank" rel="noreferrer">
                      Política de Privacidade
                    </a>
                    .
                  </span>
                </label>
              )}
              {mode === 'login' && (
                <p className="au-forgot">
                  <Link to="/esqueci-senha">Esqueci minha senha</Link>
                </p>
              )}
              {notice && (
                <p className="error" role="alert">
                  {notice}
                </p>
              )}
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <Button
                type="submit"
                disabled={loading || (mode === 'register' && !accepted)}
                className="full au-submit"
              >
                {loading ? '…' : mode === 'login' ? 'Entrar' : 'Criar conta'}
              </Button>
              {/* Login com Google (RF-002): só com ele ligado no servidor; empresa continua pelo
                  cadastro com CNPJ. */}
              {(mode === 'login' || role !== 'company') && (
                <GoogleButton mode={mode} role={role === 'company' ? undefined : role} />
              )}
              <p className="au-alt">
                {mode === 'login' ? 'Novo por aqui? ' : 'Já tem conta? '}
                <button
                  type="button"
                  className="link"
                  onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
                >
                  {mode === 'login' ? 'Crie sua conta' : 'Entrar'}
                </button>
              </p>
            </form>
          )}
        </div>
      </div>
      <AuthPanel />
    </main>
  );
}
