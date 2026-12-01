/**
 * Service de autenticação (camada de service): as regras de cadastro, login, renovação do token,
 * saída, confirmação de e-mail e troca de senha (ADR 6).
 * Senha: nunca é guardada; vai para o banco só o hash do bcrypt, com custo BCRYPT_SALT_ROUNDS (12).
 * Sessão: o login devolve um par de tokens. O access token é um JWT assinado com JWT_SECRET que
 * vale 1 hora (JWT_EXPIRES_IN) e vai em toda requisição. O refresh token é um texto aleatório que
 * vale 7 dias (REFRESH_TOKEN_EXPIRES_DAYS), serve só para pedir um par novo e é rotativo: a cada
 * uso o antigo é revogado. Do refresh, a tabela user_sessions guarda só o hash SHA-256.
 * Quem chama: o auth.controller (rotas /api/auth); google, mfa e contact service reaproveitam
 * os helpers exportados (issueSession, openSession, appLink).
 * O que chama: auth, session e tokens repository (SQL), as fachadas de perfis, LGPD e avisos, a
 * auditoria e o e-mail.
 * Dentro: helpers (signAccessToken, toPublic, issueSession, openSession) e o objeto authService.
 */
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { ulid } from 'ulid';
import type {
  AuthResponse,
  LoginResponse,
  MfaChallenge,
  PublicUser,
  RefreshResponse,
  UserRole,
  UserStatus,
} from '@escambo/types';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { clock } from '../../utils/clock';
import { HttpError } from '../../utils/http-error';
import { isBrazilTimezone, timezoneOf } from '../../utils/timezone';
import { notificationsFacade } from '../notifications/notifications.facade';
import { profilesFacade } from '../profiles/profiles.facade';
import { quietPassOf, quietWindowOf } from '../notifications/quiet-hours';
import { lgpdFacade } from '../lgpd/lgpd.facade';
import { CURRENT_LEGAL_VERSION } from '../lgpd/legal-versions';
import { auditService } from '../audit/audit.service';
import { generateRefreshToken, hashToken } from '../../utils/tokens';
import { mailService } from '../mail/mail.service';
import { authRepository, type UserRow } from './auth.repository';
import { emailChangeRepository } from './email-change.repository';
import { sessionRepository } from './session.repository';
import { tokensRepository } from './tokens.repository';
import { mfaRepository } from './mfa.repository';
import { MFA_TOKEN_TTL_SECONDS, signMfaToken, verifyMfaToken } from './mfa-token';
import { enabledMfa, verifySecondFactor } from './mfa.verify';
import type { ChangePasswordInput, LoginInput, LoginMfaInput, RegisterInput } from './auth.schema';
import { userAgentOf } from '../../utils/user-agent';

// IP e navegador de quem abre a sessão: ficam gravados na linha da sessão (user_sessions).
export interface SessionContext {
  ip?: string | null;
  userAgent?: string | null;
}

let dummy: Promise<string> | null = null;
/** Hash de uma senha que ninguém tem, com o mesmo custo das reais; calculado uma vez, sob demanda. */
function dummyHash(): Promise<string> {
  dummy ??= bcrypt.hash(`sem-conta-${ulid()}`, env.BCRYPT_SALT_ROUNDS);
  return dummy;
}

/**
 * Assina o access token (JWT). Dentro vão só o ULID (sub), o id numérico (uid) e o papel (role),
 * assinados com JWT_SECRET e com validade JWT_EXPIRES_IN (1 hora, RF-003). O status não vai no
 * token: o authenticate lê a conta no banco a cada requisição, então banir vale na hora.
 */
function signAccessToken(user: { id: number; ulid: string; role: string }): string {
  return jwt.sign({ sub: user.ulid, uid: user.id, role: user.role }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

// Converte a linha de users no PublicUser que a API devolve: sem o hash da senha e com os campos
// em camelCase, como o front espera.
function toPublic(user: UserRow): PublicUser {
  return {
    id: user.id,
    ulid: user.ulid,
    email: user.email,
    role: user.role as UserRole,
    status: user.status as UserStatus,
    emailVerified: user.email_verified_at != null,
    emailFrequency: user.email_frequency ?? 'instant',
    digestHour: user.digest_hour ?? env.DIGEST_HOUR,
    timezone: timezoneOf(user.timezone),
    timezoneChosen: isBrazilTimezone(user.timezone),
    quietHours: quietWindowOf(user.push_quiet_start, user.push_quiet_end),
    quietPass: quietPassOf(user.push_quiet_pass),
  };
}

/** IP e navegador de quem fez a requisição: a prova do consentimento (LGPD art. 8 §2). */
export interface RequestContext {
  ip: string | null;
  userAgent: string | null;
}

// Monta o link completo para uma tela do site: APP_URL (sem a barra do fim) + o caminho recebido.
// Usado nos links dos e-mails (confirmar e-mail, redefinir senha) e por outros services.
export const appLink = (path: string): string => `${env.APP_URL.replace(/\/$/, '')}${path}`;

/** Gera um token de uso único, guarda só o hash e devolve o valor para ir no link. */
async function issueOneTimeToken(
  purpose: 'verify_email' | 'password_reset',
  userId: number,
  ttlMs: number,
): Promise<string> {
  await tokensRepository.invalidateOpen(purpose, userId);
  const token = generateRefreshToken();
  await tokensRepository.create(purpose, userId, hashToken(token), new Date(Date.now() + ttlMs));
  return token;
}

/** E-mail de boas-vindas com o link de confirmação (melhor esforço). */
async function sendVerification(user: { id: number; email: string }): Promise<void> {
  if (!mailService.enabled()) return;
  const token = await issueOneTimeToken(
    'verify_email',
    user.id,
    env.EMAIL_VERIFY_TTL_HOURS * 3_600_000,
  );
  await mailService.send({
    userId: user.id,
    to: user.email,
    template: 'verify_email',
    vars: {
      link: appLink(`/verificar-email?token=${token}`),
      validity: `${env.EMAIL_VERIFY_TTL_HOURS} horas`,
    },
  });
}

/** Emite um novo par (access token JWT + refresh token opaco) e persiste a sessão. */
export async function issueSession(user: UserRow, ctx: SessionContext): Promise<RefreshResponse> {
  // O refresh é um texto aleatório de 48 bytes (não é JWT) e vence em 7 dias (RF-004).
  const refreshToken = generateRefreshToken();
  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_EXPIRES_DAYS * 24 * 60 * 60 * 1000);

  // Grava a sessão com o hash SHA-256 do refresh, nunca o token em si: quem vazar a tabela não
  // consegue usar nenhuma sessão. O token de verdade só vai para o cliente, na resposta.
  await sessionRepository.create({
    userId: user.id,
    tokenHash: hashToken(refreshToken),
    expiresAt,
    ip: ctx.ip ?? null,
    userAgent: userAgentOf(ctx.userAgent),
  });

  return { accessToken: signAccessToken(user), refreshToken };
}

/**
 * E-mails com poderes de admin (env ADMIN_EMAILS, separados por vírgula). Entradas que começam
 * com "@" valem para o domínio inteiro (ex.: "@admin.escambo.test").
 */
export function isAdminEmail(email: string): boolean {
  const e = email.trim().toLowerCase();
  return env.ADMIN_EMAILS.split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) => (entry.startsWith('@') ? e.endsWith(entry) : e === entry));
}

/**
 * Cancela os pedidos de troca de e-mail abertos (RF-017) quando a senha muda: quem pediu pode ser
 * alguém que sabia a senha antiga. Só entra na auditoria se havia pedido aberto.
 */
export async function cancelEmailChanges(
  userId: number,
  reason: 'password_changed' | 'password_reset' | 'google_claim' | 'user',
  ctx: Partial<RequestContext>,
): Promise<number> {
  const cancelled = await emailChangeRepository.cancelOpen(userId);
  if (cancelled > 0) {
    void auditService.log({
      userId,
      action: 'email_change_cancelled',
      entityType: 'user',
      entityId: userId,
      newValue: { reason, cancelled },
      ip: ctx.ip ?? null,
      userAgent: userAgentOf(ctx.userAgent),
    });
  }
  return cancelled;
}

/** Suspenso mantém sessão de consulta; banimento/exclusão continuam sem acesso. */
export function assertSessionAllowed(user: { status: string; deleted_at?: Date | null }): void {
  if (user.deleted_at) {
    throw new HttpError(403, 'Esta conta foi excluída a pedido do titular.', 'account_deleted');
  }
  if (user.status === 'banned') {
    throw new HttpError(403, 'Conta banida. Fale com o suporte.', 'account_banned');
  }
}

// Monta o erro 409 'cnpj_taken' do cadastro de empresa (CNPJ já usado em outra conta).
const cnpjTaken = (): HttpError =>
  new HttpError(409, 'Este CNPJ já está em outra conta do Escambo.', 'cnpj_taken');

// Monta o erro 401 'invalid_mfa_token' do 2º passo do login: o passe venceu ou não vale mais.
const invalidMfaToken = (): HttpError =>
  new HttpError(401, 'A verificação expirou. Entre com a senha de novo.', 'invalid_mfa_token');

/**
 * Fim do login (com ou sem segundo fator): a promoção a admin por ADMIN_EMAILS, que vale também
 * para contas já existentes, e a sessão. A troca de e-mail (RF-017) nunca leva uma conta comum a
 * um endereço da lista: não vira caminho para cá.
 */
export async function openSession(user: UserRow, ctx: SessionContext): Promise<AuthResponse> {
  // E-mail na lista ADMIN_EMAILS e conta não suspensa: vira admin no banco antes de assinar.
  if (user.status !== 'suspended' && user.role !== 'admin' && isAdminEmail(user.email)) {
    await authRepository.updateRole(user.id, 'admin');
    user.role = 'admin';
  }
  const tokens = await issueSession(user, ctx);
  return { ...tokens, user: toPublic(user) };
}

/**
 * O aceite dos Termos e da Política no cadastro vira registro na versão vigente, com IP e navegador
 * (ADR 54). Gravado pelo servidor, e não pelo cliente: toda conta nasce com a trilha, pelo cadastro
 * com senha ou pelo Google (RF-002). Falha aqui não derruba o cadastro — a faixa de atualização da
 * política cura na próxima entrada.
 */
export async function recordSignupConsents(userId: number, ctx: RequestContext): Promise<void> {
  const userAgent = userAgentOf(ctx.userAgent);
  for (const type of ['terms_of_use', 'privacy_policy'] as const) {
    const version = CURRENT_LEGAL_VERSION[type];
    try {
      await lgpdFacade.recordConsent({
        userId,
        type,
        version,
        accepted: true,
        ip: ctx.ip,
        userAgent,
      });
      void auditService.log({
        userId,
        action: 'lgpd_consent',
        entityType: 'consent',
        newValue: { type, version, accepted: true },
        ip: ctx.ip,
        userAgent,
      });
    } catch (err) {
      logger.warn({ err, userId, type }, 'consentimento do cadastro não gravado');
    }
  }
}

/** Regras de negócio de autenticação (RF-001 a RF-004, RNF-013). */
export const authService = {
  /**
   * Cadastro com e-mail e senha (RF-001). Recebe o corpo já validado pelo auth.schema e o IP e o
   * navegador. Cria a conta (e o perfil da empresa, se for empresa), grava o aceite dos Termos e
   * manda o e-mail de confirmação. Devolve o usuário público; a conta nasce pending_verification.
   */
  async register(input: RegisterInput, ctx: RequestContext): Promise<PublicUser> {
    // E-mail já usado em outra conta: 409 email_taken.
    const existing = await authRepository.findByEmail(input.email);
    if (existing) {
      throw new HttpError(409, 'E-mail já cadastrado', 'email_taken'); // RN-001
    }

    // A senha vira hash do bcrypt, que já embute um sal aleatório e é lento de propósito (custo
    // 12): igual a senha não dá hash igual, e testar senhas em massa fica caro. O ULID é o id
    // público da conta, o que aparece na URL.
    const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_SALT_ROUNDS); // RNF-011
    const userUlid = ulid();

    // Lista de admins (ADMIN_EMAILS) tem precedência sobre o papel pedido no cadastro.
    const role: UserRole = isAdminEmail(input.email) ? 'admin' : input.role;
    // Conta de empresa (RF-018): o CNPJ é único entre contas. Conferido antes de criar a conta, e
    // de novo pela chave única ao gravar (duas empresas com o mesmo CNPJ ao mesmo tempo).
    const company = role === 'company' ? input.company! : null;
    if (company && (await profilesFacade.cnpjTaken(company.cnpj))) throw cnpjTaken();
    const id = await authRepository.create({
      ulid: userUlid,
      email: input.email,
      passwordHash,
      role,
      timezone: input.timezone ?? null,
    });
    if (company) {
      try {
        await profilesFacade.createCompany(id, company);
      } catch (err) {
        // A conta não fica pela metade: sem o perfil da empresa, ela não nasce.
        await authRepository.deleteUnfinished(id);
        if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw cnpjTaken();
        throw err;
      }
    }

    // Registra o aceite dos Termos de Uso e da Política de Privacidade (LGPD), com IP e navegador.
    await recordSignupConsents(id, ctx);

    // Boas-vindas + confirmação de e-mail. Falha no e-mail não derruba o cadastro.
    try {
      await sendVerification({ id, email: input.email });
    } catch (err) {
      logger.warn({ err, userId: id }, 'e-mail de confirmação não enviado');
    }

    // O cadastro não abre sessão: devolve os dados públicos, e o login vem depois.
    return {
      id,
      ulid: userUlid,
      email: input.email,
      role,
      status: 'pending_verification',
      emailVerified: false,
      emailFrequency: 'instant',
      digestHour: env.DIGEST_HOUR,
      timezone: timezoneOf(input.timezone),
      timezoneChosen: input.timezone !== undefined,
      quietHours: null,
      quietPass: null,
    };
  },

  /** Confirma o e-mail pelo token do link (uso único, com validade). */
  async verifyEmail(token: string): Promise<PublicUser> {
    const userId = await tokensRepository.consume('verify_email', hashToken(token));
    if (!userId) throw new HttpError(400, 'Link inválido ou vencido', 'invalid_token');
    await authRepository.markEmailVerified(userId);
    const user = await authRepository.findById(userId);
    if (!user) throw new HttpError(404, 'Usuário não encontrado', 'user_not_found');
    return toPublic(user);
  },

  /** Reenvia o link de confirmação (409 se já confirmado). */
  async resendVerification(userId: number): Promise<void> {
    const user = await authRepository.findById(userId);
    if (!user) throw new HttpError(404, 'Usuário não encontrado', 'user_not_found');
    if (user.email_verified_at) {
      throw new HttpError(409, 'Este e-mail já foi confirmado', 'already_verified');
    }
    await sendVerification(user);
  },

  /**
   * "Esqueci minha senha": sempre responde igual (sem revelar se o e-mail existe). Se existir
   * uma conta ativa, envia o link de redefinição com validade curta.
   */
  async forgotPassword(email: string): Promise<void> {
    const user = await authRepository.findByEmail(email);
    if (!user || user.deleted_at || user.status === 'banned') return;
    if (!mailService.enabled()) return;
    const token = await issueOneTimeToken(
      'password_reset',
      user.id,
      env.PASSWORD_RESET_TTL_MINUTES * 60_000,
    );
    await mailService.send({
      userId: user.id,
      to: user.email,
      template: 'password_reset',
      vars: {
        link: appLink(`/redefinir-senha?token=${token}`),
        validity: `${env.PASSWORD_RESET_TTL_MINUTES} minutos`,
      },
    });
  },

  /** Define a nova senha pelo token (uso único) e encerra todas as sessões abertas. */
  async resetPassword(token: string, password: string): Promise<void> {
    const userId = await tokensRepository.consume('password_reset', hashToken(token));
    if (!userId) throw new HttpError(400, 'Link inválido ou vencido', 'invalid_token');
    const passwordHash = await bcrypt.hash(password, env.BCRYPT_SALT_ROUNDS);
    await authRepository.updatePassword(userId, passwordHash);
    await authRepository.markEmailVerified(userId); // quem redefine provou controlar o e-mail
    await sessionRepository.revokeAllForUser(userId);
    // Quem redefine a senha pode estar tirando o acesso de um aparelho perdido: o push vai junto.
    await notificationsFacade.removeAllPushSubscriptions(userId);
    // E pode estar retomando a conta de quem sabia a senha antiga: a troca de e-mail que essa
    // pessoa pediu (RF-017) deixa de valer, mesmo que o link já esteja na caixa dela.
    await cancelEmailChanges(userId, 'password_reset', {});
  },

  /**
   * Troca de senha com login (RF-017). A senha atual confirma que é o titular, e não alguém com
   * o aparelho aberto. Grava a nova, encerra todas as sessões (RN-008) e abre uma nova só para
   * quem trocou: as outras caem, esta segue. Fica na auditoria e o titular é avisado por e-mail.
   */
  async changePassword(
    userId: number,
    input: ChangePasswordInput,
    ctx: RequestContext,
  ): Promise<RefreshResponse> {
    const user = await authRepository.findById(userId);
    if (!user) throw new HttpError(404, 'Usuário não encontrado', 'user_not_found');
    const ok =
      user.password_hash != null &&
      (await bcrypt.compare(input.currentPassword, user.password_hash));
    if (!ok) throw new HttpError(400, 'Senha atual incorreta', 'wrong_password');
    if (input.newPassword === input.currentPassword) {
      throw new HttpError(400, 'A nova senha precisa ser diferente da atual', 'same_password');
    }

    const passwordHash = await bcrypt.hash(input.newPassword, env.BCRYPT_SALT_ROUNDS);
    await authRepository.updatePassword(userId, passwordHash);
    const revoked = await sessionRepository.revokeAllForUser(userId);
    // Troca de e-mail pendente cai junto (o aviso do pedido manda trocar a senha se não foi você).
    await cancelEmailChanges(userId, 'password_changed', ctx);
    const tokens = await issueSession(user, ctx);

    const userAgent = userAgentOf(ctx.userAgent);
    void auditService.log({
      userId,
      action: 'password_changed',
      entityType: 'user',
      entityId: userId,
      newValue: { sessionsRevoked: revoked },
      ip: ctx.ip,
      userAgent,
    });
    // Aviso de segurança: vai mesmo com os e-mails de novidades desligados. Melhor esforço.
    await mailService.send({
      userId,
      to: user.email,
      template: 'notification',
      vars: {
        title: 'Sua senha foi alterada',
        body: 'A senha da sua conta no Escambo acabou de ser trocada, e as outras sessões abertas foram encerradas. Se não foi você, redefina a senha agora e fale com o suporte.',
        link: appLink('/esqueci-senha'),
        cta: 'Redefinir senha',
      },
    });
    return tokens;
  },

  /**
   * Login com a senha (RF-002). Conta com a verificação em duas etapas ativa (ADR 66) não leva a
   * sessão aqui: leva o passe de 5 minutos para POST /auth/login/mfa. As regras da conta (banida,
   * excluída) valem antes; a promoção a admin por ADMIN_EMAILS só depois do segundo fator.
   */
  async login(input: LoginInput, ctx: SessionContext = {}): Promise<LoginResponse> {
    // 1. Busca a conta pelo e-mail (pode não existir).
    const user = await authRepository.findByEmail(input.email);
    // 2. Compara a senha digitada com o hash guardado; o bcrypt.compare refaz o hash com o sal
    // que está dentro do hash guardado e confere se bate. Sem conta, compara com o hash falso.
    // Conta inexistente também paga um bcrypt: o tempo de resposta não diz se o e-mail existe.
    const ok = await bcrypt.compare(input.password, user?.password_hash || (await dummyHash()));
    if (!user || !user.password_hash || !ok) {
      // RNF-018: tentativa registrada com IP. O e-mail digitado não é guardado: pode ser o de
      // outra pessoa, digitado errado. Com conta, fica o id de quem foi o alvo.
      void auditService.log({
        userId: user?.id ?? null,
        action: 'auth.login_failed',
        entityType: user ? 'user' : null,
        entityId: user?.id ?? null,
        newValue: {
          reason: !user ? 'unknown_account' : user.password_hash ? 'wrong_password' : 'no_password',
        },
        ip: ctx.ip ?? null,
        userAgent: ctx.userAgent ?? null,
      });
      // A mesma mensagem para e-mail errado e senha errada: não diz qual dos dois falhou.
      throw new HttpError(401, 'Credenciais inválidas', 'invalid_credentials');
    }

    // 3. Senha certa, mas conta excluída ou banida não entra (403).
    assertSessionAllowed(user);

    // 4. Com a verificação em duas etapas ligada, devolve o passe do segundo passo, sem tokens.
    if (await mfaRepository.isEnabled(user.id)) {
      const challenge: MfaChallenge = {
        mfaRequired: true,
        mfaToken: signMfaToken(user.ulid),
        expiresInSeconds: MFA_TOKEN_TTL_SECONDS,
      };
      return challenge;
    }
    // 5. Sem segundo fator: abre a sessão e devolve o access token, o refresh e o usuário.
    return openSession(user, ctx);
  },

  /**
   * Segundo passo do login (ADR 66): o passe do primeiro e o código do app ou de recuperação. Passe
   * vencido, adulterado ou de conta que não tem mais a 2FA: 401 invalid_mfa_token (volta à senha).
   * Conta banida ou excluída entre os dois passos recebe a mesma recusa do login.
   */
  async loginMfa(input: LoginMfaInput, ctx: SessionContext = {}): Promise<AuthResponse> {
    const userUlid = verifyMfaToken(input.mfaToken);
    const user = userUlid ? await authRepository.findByUlid(userUlid) : undefined;
    if (!user) throw invalidMfaToken();
    assertSessionAllowed(user);
    const row = enabledMfa(await mfaRepository.findByUser(user.id, clock.now()));
    if (!row) throw invalidMfaToken();
    await verifySecondFactor(row, input.code, { context: 'login', ctx });
    return openSession(user, ctx);
  },

  /** Rotação de refresh token: valida, revoga o antigo e emite um novo par. */
  // Quem chama: POST /api/auth/refresh. O web chama sozinho quando uma requisição toma 401 porque
  // o access token de 1 hora venceu. Recebe o refresh e devolve um par novo (access + refresh).
  async refresh(refreshToken: string, ctx: SessionContext = {}): Promise<RefreshResponse> {
    // O banco só tem o hash: calcula o SHA-256 do token recebido e procura a sessão por ele.
    // Válida quer dizer não revogada e ainda dentro dos 7 dias.
    const tokenHash = hashToken(refreshToken);
    const session = await sessionRepository.findValidByHash(tokenHash);
    if (!session) {
      throw new HttpError(401, 'Refresh token inválido ou expirado', 'invalid_refresh');
    }

    // A conta pode ter sido banida ou excluída depois do login: confere de novo antes de renovar.
    const user = await authRepository.findById(session.user_id);
    if (!user) {
      throw new HttpError(401, 'Refresh token inválido ou expirado', 'invalid_refresh');
    }
    assertSessionAllowed(user);

    // Rotação: só quem de fato revogou o token antigo leva o par novo. Outra requisição com o
    // mesmo token, ao mesmo tempo, chega aqui com a sessão já revogada e é recusada.
    if (!(await sessionRepository.revokeByHash(tokenHash))) {
      throw new HttpError(401, 'Refresh token inválido ou expirado', 'invalid_refresh');
    }
    // Emite o par novo e grava a sessão nova; o refresh antigo não serve mais para nada.
    return issueSession(user, ctx);
  },

  /**
   * Sair deste aparelho: revoga a sessão do refresh recebido. Não dá erro se o token já não vale.
   * Sem o refresh, a sessão não se renova: o access token que ficou com o cliente vence em 1 hora.
   */
  async logout(refreshToken: string): Promise<void> {
    await sessionRepository.revokeByHash(hashToken(refreshToken));
  },

  /** Encerra todas as sessões do usuário (RN-008). */
  async logoutAll(userUlid: string): Promise<number> {
    const user = await authRepository.findByUlid(userUlid);
    if (!user) {
      throw new HttpError(404, 'Usuário não encontrado', 'user_not_found');
    }
    // O aparelho perdido para de receber os avisos junto com a sessão.
    await notificationsFacade.removeAllPushSubscriptions(user.id);
    // Revoga todas as sessões abertas da conta e devolve quantas foram encerradas.
    return sessionRepository.revokeAllForUser(user.id);
  },

  // Os dados públicos da conta logada (GET /api/auth/me), buscados pelo ULID que está no token.
  async getByUlid(userUlid: string): Promise<PublicUser> {
    const user = await authRepository.findByUlid(userUlid);
    if (!user) {
      throw new HttpError(404, 'Usuário não encontrado', 'user_not_found');
    }
    return toPublic(user);
  },
};
