import type { PoolConnection } from 'mysql2/promise';
import type {
  EmailPreference,
  Notification,
  NotificationList,
  QuietPassCategory,
  UpdateEmailPreferenceRequest,
} from '@escambo/types';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { realtime } from '../../config/realtime';
import { HttpError } from '../../utils/http-error';
import { timezoneOf } from '../../utils/timezone';
import { pushService } from './push.service';
import { quietPassOf, quietWindowOf } from './quiet-hours';
import { authFacade } from '../auth/auth.facade';
import { EMAILED_NOTIFICATION_TYPES, mailService, notificationLink } from '../mail/mail.service';
import { DEADLINE_FIRST_TYPES } from './deadline-types';
import { notificationsRepository, type NotificationRow } from './notifications.repository';

/** O título cabe em notifications.title (VARCHAR(150)). */
export const NOTIFICATION_TITLE_MAX = 150;

/** A cópia de e-mail não pode voltar depois de a anonimização apagar a caixa de saída. */
const GUARDED_EMAIL_TYPES = new Set(['dropout_decided', 'support_reply', 'support_resolved']);

/**
 * Corta o título na coluna, com reticência: um título que carrega o nome da contratação ("Prazo
 * estourado: …", ADR 56; "Marco atrasado: …") não pode derrubar a notificação inteira.
 */
export const clipTitle = (title: string): string =>
  title.length <= NOTIFICATION_TITLE_MAX
    ? title
    : `${title.slice(0, NOTIFICATION_TITLE_MAX - 1).trimEnd()}…`;

/** Notificações relevantes também vão por e-mail (melhor esforço, fora do caminho da resposta). */
async function emailNotification(
  userId: number,
  params: {
    type: string;
    title: string;
    body?: string | null;
    data?: Record<string, unknown> | null;
  },
): Promise<void> {
  if (!EMAILED_NOTIFICATION_TYPES.has(params.type) || !mailService.enabled()) return;
  const user = await authFacade.findById(userId);
  // Avisos opcionais não entregam conteúdo à conta banida; suspenso mantém a consulta (RN-007).
  if (!user || user.deleted_at || user.status === 'banned') return;
  // Resumo diário (job) ou só e-mails essenciais: nada de e-mail por evento (ADR 27).
  if (user.email_frequency && user.email_frequency !== 'instant') return;
  await mailService.send({
    userId,
    to: user.email,
    template: 'notification',
    vars: { title: params.title, body: params.body ?? null, link: notificationLink(params.data) },
    ...(GUARDED_EMAIL_TYPES.has(params.type) ? { requireActiveUser: true } : {}),
  });
}

export interface NotifyInput {
  type: string;
  title: string;
  body?: string | null;
  data?: Record<string, unknown> | null;
}

/** Uma notificação gravada, pronta para o envio (o título já cortado). */
export interface SavedNotification {
  userId: number;
  id: number;
  params: NotifyInput;
}

// Converte a linha do banco na notificação da API: abre o JSON de `data` (se vier como texto),
// troca is_read 0/1 por booleano e a data por texto ISO.
export function toNotification(r: NotificationRow): Notification {
  const data =
    r.data == null
      ? null
      : typeof r.data === 'string'
        ? (JSON.parse(r.data) as Record<string, unknown>)
        : r.data;
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    body: r.body,
    data,
    isRead: Boolean(r.is_read),
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export const notificationsService = {
  /**
   * Grava a notificação in-app (na transação de quem chama, se houver) com o título cortado e
   * devolve o que o envio precisa. Lança se o banco falhar: quem grava dentro de uma transação
   * (os lembretes, ADR 58) desfaz tudo e tenta na rodada seguinte.
   */
  async persist(
    userId: number,
    input: NotifyInput,
    conn?: PoolConnection,
  ): Promise<SavedNotification> {
    // O mesmo título, cortado, no banco, no socket, no e-mail e no push.
    const params = { ...input, title: clipTitle(input.title) };
    const id = await notificationsRepository.create(
      {
        userId,
        type: params.type,
        title: params.title,
        body: params.body ?? null,
        data: params.data != null ? JSON.stringify(params.data) : null,
      },
      conn,
    );
    return { userId, id, params };
  },

  /**
   * Envia uma notificação já gravada: socket, e-mail e push. Nunca lança. `passCategory` é só
   * para o push (ADR 56): não é gravada, não vai no socket nem no e-mail; `ownTag` dá etiqueta
   * própria ao aviso no aparelho (ADR 58).
   */
  dispatch(
    saved: SavedNotification,
    opts: { passCategory?: QuietPassCategory; ownTag?: boolean } = {},
  ): void {
    const { userId, id, params } = saved;
    try {
      // Push em tempo real para as conexões do usuário (badge, toast, invalidação de cache).
      const pushed: Notification = {
        id,
        type: params.type,
        title: params.title,
        body: params.body ?? null,
        data: params.data ?? null,
        isRead: false,
        createdAt: new Date().toISOString(),
      };
      // A emissão registra a própria falha e nunca rejeita (config/realtime.ts).
      void realtime.emitToUser(userId, 'notification:new', pushed);
      emailNotification(userId, params).catch((err) =>
        logger.warn({ err, type: params.type }, 'e-mail da notificação falhou'),
      );
      // Aviso no navegador dos aparelhos ligados (ADR 52): mesmo tratamento do e-mail.
      void pushService.notify(userId, {
        ...params,
        notificationId: id,
        ...(opts.passCategory ? { passCategory: opts.passCategory } : {}),
        ...(opts.ownTag ? { ownTag: true } : {}),
      });
    } catch (err) {
      logger.warn({ err, type: params.type }, 'envio da notificação falhou');
    }
  },

  /**
   * Cria uma notificação in-app e a envia. Best-effort: usada em hooks de evento, nunca lança.
   */
  async notify(
    userId: number,
    input: NotifyInput,
    opts: { passCategory?: QuietPassCategory } = {},
  ): Promise<void> {
    try {
      notificationsService.dispatch(await notificationsService.persist(userId, input), opts);
    } catch (err) {
      logger.warn({ err }, 'notify falhou');
    }
  },

  // GET /notifications: busca a página pedida (pula (page - 1) * limit) e conta as não lidas,
  // em paralelo. Devolve os itens, o total de não lidas, a página e o limite.
  async list(userId: number, page: number, limit: number): Promise<NotificationList> {
    const [rows, unreadCount] = await Promise.all([
      notificationsRepository.listForUser(userId, limit, (page - 1) * limit),
      notificationsRepository.countUnread(userId),
    ]);
    return { items: rows.map(toNotification), unreadCount, page, limit };
  },

  // Marca uma notificação como lida. 404 se ela não existe, não é do usuário ou já estava lida.
  async markRead(id: number, userId: number): Promise<void> {
    const ok = await notificationsRepository.markRead(id, userId);
    if (!ok) throw new HttpError(404, 'Notificação não encontrada', 'notification_not_found');
  },

  // Marca todas as não lidas do usuário como lidas; devolve quantas mudaram.
  async markAllRead(userId: number): Promise<number> {
    return notificationsRepository.markAllRead(userId);
  },

  // ---------- Preferência de e-mail (ADR 27) ----------

  // GET /notifications/preferences: frequência dos e-mails, hora do resumo, fuso e silêncio do
  // push, lidos da conta; o que não foi escolhido volta com o padrão.
  async getEmailPreference(userId: number): Promise<EmailPreference> {
    const user = await authFacade.findById(userId);
    return {
      emailFrequency: user?.email_frequency ?? 'instant',
      digestHour: user?.digest_hour ?? env.DIGEST_HOUR,
      timezone: timezoneOf(user?.timezone),
      quietHours: quietWindowOf(user?.push_quiet_start, user?.push_quiet_end),
      quietPass: quietPassOf(user?.push_quiet_pass),
    };
  },

  /** Frequência e hora do resumo do dia (ADR 42): muda só o que vier e devolve como ficou. */
  async setEmailPreference(
    userId: number,
    change: UpdateEmailPreferenceRequest,
  ): Promise<EmailPreference> {
    await authFacade.setEmailPreference(userId, change);
    return this.getEmailPreference(userId);
  },

  /**
   * Resumo diário de um usuário: as notificações desde o último resumo (ou das últimas 24h)
   * num e-mail só. Devolve quantos itens foram; 0 = nada enviado (mas o dia fica marcado).
   */
  async sendDigest(
    user: { id: number; email: string; last_digest_at: Date | null },
    now: Date,
  ): Promise<number> {
    // 1. Pega o que chegou desde o último resumo (ou 24 h), com os de prazo curto primeiro.
    const since = user.last_digest_at ?? new Date(now.getTime() - 24 * 3_600_000);
    const rows = await notificationsRepository.listSince(user.id, since, {
      first: [...DEADLINE_FIRST_TYPES],
    });
    // 2. Tendo algo, manda um e-mail só com título, texto e link de cada notificação.
    if (rows.length > 0) {
      const items = rows.map(toNotification).map((n) => ({
        title: n.title,
        body: n.body,
        link: notificationLink(n.data),
      }));
      await mailService.send({
        userId: user.id,
        to: user.email,
        template: 'digest',
        vars: { items },
        ...(rows.some((r) => GUARDED_EMAIL_TYPES.has(r.type)) ? { requireActiveUser: true } : {}),
      });
    }
    // 3. Marca o dia como tratado mesmo sem e-mail, para não rodar de novo hoje.
    await notificationsRepository.markDigest(user.id, now);
    return rows.length;
  },
};
