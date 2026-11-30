import { CheckCircle2, KeyRound, MailCheck, XCircle } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, Field, Input } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { usePageTitle } from '../../lib/title';
import { BrandMark } from '../../components/BrandMark';

/** Página pública pequena (fora do app shell) com a marca e um cartão. */
function PublicCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="auth-simple">
      <Link to="/login" className="brand">
        <BrandMark />
        <span className="brand-name">Escambo</span>
      </Link>
      <section className="card auth-card">
        <h1>{title}</h1>
        {children}
      </section>
    </main>
  );
}

/** /esqueci-senha — pede o e-mail; a resposta é a mesma exista ou não a conta. */
export function ForgotPasswordView() {
  usePageTitle('Esqueci minha senha');
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Enviar: POST /api/auth/forgot-password com o e-mail. Deu certo, troca o formulário pela
  // mensagem "enviamos um link"; deu erro, mostra a mensagem embaixo do campo.
  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await api.forgotPassword(email);
      setSent(true);
    } catch (er) {
      setError(er instanceof Error ? er.message : 'Erro ao enviar');
    } finally {
      setLoading(false);
    }
  }

  return (
    <PublicCard title="Esqueci minha senha">
      {sent ? (
        <div className="stack center" data-testid="forgot-sent" role="status">
          <span className="done-ico">
            <MailCheck size={28} />
          </span>
          <p className="muted">
            Se existir uma conta para <strong>{email}</strong>, enviamos um link para criar uma nova
            senha. Ele vale por 1 hora.
          </p>
          <Link to="/login">Voltar para entrar</Link>
        </div>
      ) : (
        <form onSubmit={submit} className="stack">
          <p className="muted tiny">
            Informe o e-mail da sua conta. Você recebe um link para definir uma nova senha.
          </p>
          <Field label="E-mail">
            <Input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              placeholder="voce@exemplo.com"
            />
          </Field>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <Button type="submit" className="full" disabled={loading}>
            {loading ? '…' : 'Enviar link'}
          </Button>
          <p className="muted tiny center">
            <Link to="/login">Voltar para entrar</Link>
          </p>
        </form>
      )}
    </PublicCard>
  );
}

/** /redefinir-senha?token=… — define a nova senha com o token do e-mail. */
export function ResetPasswordView() {
  usePageTitle('Redefinir senha');
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mismatch, setMismatch] = useState(false);
  const [done, setDone] = useState(false);

  // Salvar nova senha: as duas senhas precisam ser iguais. Manda token + senha para
  // POST /api/auth/reset-password; deu certo, mostra o aviso e vai para /login em 2,5 s.
  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setMismatch(password !== confirm);
    if (password !== confirm) {
      setError('As senhas não conferem');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await api.resetPassword(token, password);
      setDone(true);
      setTimeout(() => navigate('/login', { replace: true }), 2500);
    } catch (er) {
      setError(er instanceof Error ? er.message : 'Erro ao redefinir');
    } finally {
      setLoading(false);
    }
  }

  if (!token) {
    return (
      <PublicCard title="Redefinir senha">
        <p className="muted">Link incompleto. Peça um novo em "Esqueci minha senha".</p>
        <Link to="/esqueci-senha">Pedir novo link</Link>
      </PublicCard>
    );
  }

  return (
    <PublicCard title="Redefinir senha">
      {done ? (
        <div className="stack center" data-testid="reset-done" role="status">
          <span className="done-ico">
            <CheckCircle2 size={28} />
          </span>
          <p className="muted">
            Senha alterada. Todas as sessões anteriores foram encerradas; entre de novo.
          </p>
          <Link to="/login">Entrar</Link>
        </div>
      ) : (
        <form onSubmit={submit} className="stack">
          <Field label="Nova senha">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              autoComplete="new-password"
              placeholder="mínimo 8 caracteres"
              aria-describedby={error ? 'reset-erro' : undefined}
            />
          </Field>
          <Field label="Confirmar nova senha">
            <Input
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
              minLength={8}
              autoComplete="new-password"
              aria-describedby={error ? 'reset-erro' : undefined}
              aria-invalid={mismatch}
            />
          </Field>
          {error && (
            <p className="error" id="reset-erro" role="alert">
              {error}
            </p>
          )}
          <Button type="submit" className="full" disabled={loading}>
            <KeyRound size={16} /> {loading ? '…' : 'Salvar nova senha'}
          </Button>
        </form>
      )}
    </PublicCard>
  );
}

/**
 * /confirmar-novo-email?token=… — confirma a troca de e-mail (RF-017). Ao contrário de
 * /verificar-email, pede um clique: um leitor de links do provedor de e-mail que abra a página
 * sozinho não troca o e-mail de acesso de ninguém. A API encerra todas as sessões; se esta aba
 * estava logada na mesma conta, recebe o par novo e segue dentro.
 */
export function ConfirmEmailChangeView() {
  usePageTitle('Confirmar novo e-mail');
  const [params] = useSearchParams();
  const { user, refreshUser } = useAuth();
  const token = params.get('token') ?? '';
  const [state, setState] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<{ email: string; kept: boolean } | null>(null);

  // Clique em "Confirmar novo e-mail": POST /api/auth/confirm-email-change com o token do link.
  // kept diz se esta aba continua logada (a API devolveu sessão nova); se sim, recarrega o usuário.
  async function confirm(): Promise<void> {
    setState('loading');
    try {
      // Aba logada: renova o acesso antes, senão a API não reconhece a aba e ela perde a sessão.
      if (user) await refreshUser();
      const res = await api.confirmEmailChange(token);
      setResult({ email: res.email, kept: res.session !== null });
      setState('ok');
      if (res.session) await refreshUser();
    } catch (er) {
      setState('error');
      setMessage(er instanceof Error ? er.message : 'Link inválido ou vencido');
    }
  }

  if (!token) {
    return (
      <PublicCard title="Confirmar novo e-mail">
        <p className="muted">Link incompleto. Peça a troca de novo no seu Perfil.</p>
        <Link to={user ? '/perfil' : '/login'}>{user ? 'Ir para o perfil' : 'Entrar'}</Link>
      </PublicCard>
    );
  }

  return (
    <PublicCard title="Confirmar novo e-mail">
      {(state === 'idle' || state === 'loading') && (
        <div className="stack">
          <p className="muted">
            Confirme para que este passe a ser o e-mail de acesso da sua conta. Depois da troca, as
            sessões abertas em outros aparelhos são encerradas.
          </p>
          <Button
            type="button"
            className="full"
            disabled={state === 'loading'}
            onClick={() => void confirm()}
          >
            <MailCheck size={16} /> {state === 'loading' ? 'Confirmando…' : 'Confirmar novo e-mail'}
          </Button>
        </div>
      )}
      {state === 'ok' && result && (
        <div className="stack center" data-testid="email-change-ok" role="status">
          <span className="done-ico">
            <CheckCircle2 size={28} />
          </span>
          <p className="muted">
            E-mail trocado para <strong>{result.email}</strong>.{' '}
            {result.kept
              ? 'As outras sessões foram encerradas; esta continua.'
              : 'Por segurança, as sessões abertas foram encerradas: entre com o novo e-mail.'}
          </p>
          <Link to={result.kept ? '/perfil' : '/login'}>
            {result.kept ? 'Ir para o perfil' : 'Entrar'}
          </Link>
        </div>
      )}
      {state === 'error' && (
        <div className="stack center" data-testid="email-change-error">
          <span className="done-ico err">
            <XCircle size={28} />
          </span>
          <p className="muted" role="alert">
            {message}
          </p>
          <Link to={user ? '/perfil' : '/login'}>
            {user ? 'Pedir de novo no perfil' : 'Entrar'}
          </Link>
        </div>
      )}
    </PublicCard>
  );
}

/** /verificar-email?token=… — confirma o e-mail assim que abre. */
export function VerifyEmailView() {
  usePageTitle('Confirmar e-mail');
  const [params] = useSearchParams();
  const { user, refreshUser } = useAuth();
  const token = params.get('token') ?? '';
  const [state, setState] = useState<'loading' | 'ok' | 'error'>(token ? 'loading' : 'error');
  const [message, setMessage] = useState<string>(token ? '' : 'Link incompleto.');
  const ran = useRef(false);

  // Ao abrir: manda o token para POST /api/auth/verify-email (uma vez só). Deu certo, mostra
  // "E-mail confirmado" e recarrega o usuário (GET /api/auth/me); deu erro, mostra a mensagem.
  useEffect(() => {
    if (!token || ran.current) return;
    ran.current = true; // StrictMode monta duas vezes; o token é de uso único
    api
      .verifyEmail(token)
      .then(async () => {
        setState('ok');
        await refreshUser();
      })
      .catch((er: unknown) => {
        setState('error');
        setMessage(er instanceof Error ? er.message : 'Link inválido ou vencido');
      });
  }, [token, refreshUser]);

  return (
    <PublicCard title="Confirmação de e-mail">
      {state === 'loading' && (
        <p className="muted" role="status">
          Confirmando…
        </p>
      )}
      {state === 'ok' && (
        <div className="stack center" data-testid="verify-ok" role="status">
          <span className="done-ico">
            <CheckCircle2 size={28} />
          </span>
          <p className="muted">E-mail confirmado. Obrigado!</p>
          <Link to={user ? '/' : '/login'}>{user ? 'Ir para o app' : 'Entrar'}</Link>
        </div>
      )}
      {state === 'error' && (
        <div className="stack center" data-testid="verify-error">
          <span className="done-ico err">
            <XCircle size={28} />
          </span>
          <p className="muted" role="alert">
            {message}
          </p>
          <Link to={user ? '/perfil' : '/login'}>{user ? 'Reenviar pelo app' : 'Entrar'}</Link>
        </div>
      )}
    </PublicCard>
  );
}
