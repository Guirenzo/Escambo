import type { AdminEmail } from '@escambo/types';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { activeMailProvider } from './mail.provider';
import { mailRepository, type OutboxRow } from './mail.repository';
import { renderEmail, type MailTemplate, type TemplateVars } from './mail.templates';

/** Notificações in-app que também vão por e-mail (chat e ruído de baixo valor ficam de fora). */
export const EMAILED_NOTIFICATION_TYPES = new Set([
  'contract_proposal',
  'contract_counter_offer',
  'contract_accepted',
  'contract_rejected',
  'contract_delivered',
  'contract_completed',
  'contract_revision',
  'contract_revision_granted',
  'contract_cancelled',
  'contract_expired',
  'contract_overdue',
  'deadline_extension_requested',
  'deadline_extension_accepted',
  'deadline_extension_declined',
  'deadline_extension_expired',
  'milestone_delivered',
  'milestone_approved',
  'milestone_revision',
  'milestone_overdue',
  'saved_search_match',
  'dispute_opened',
  'dispute_resolved',
  'barter_proposed',
  'barter_accepted',
  'barter_completed',
  'barter_disputed',
  'deposit_confirmed',
  'withdrawal_completed',
  'withdrawal_failed',
  'export_ready',
  'deletion_rejected',
  'review_received',
  'content_removed',
  'appeal_decided',
  'dropout_decided',
  'support_reply',
  'support_resolved',
  // ADR 58
  'contract_proposal_reminder',
  'contract_counter_offer_reminder',
  'contract_deadline_reminder',
  'contract_approval_reminder',
  'contract_extension_reminder',
  'contract_revision_stalled',
  'contract_auto_approved',
]);

/** Para onde o e-mail de notificação aponta, a partir dos dados da notificação. */
export function notificationLink(data: Record<string, unknown> | null | undefined): string {
  const base = env.APP_URL.replace(/\/$/, '');
  const supportTicketId = data?.supportTicketId;
  if (
    typeof supportTicketId === 'number' &&
    Number.isSafeInteger(supportTicketId) &&
    supportTicketId > 0
  ) {
    return data?.supportAdmin === true
      ? `${base}/admin?ticket=${supportTicketId}#suporte`
      : `${base}/suporte?ticket=${supportTicketId}`;
  }
  if (data?.dropoutId != null) return `${base}/perfil`;
  const contractId = data?.contractId;
  if (typeof contractId === 'number') return `${base}/contratos/${contractId}`;
  if (data?.barterId != null) return `${base}/trocas`;
  if (data?.withdrawalId != null || data?.paymentId != null) return `${base}/carteira`;
  if (
    data?.exportRequestId != null ||
    data?.deletionRequestId != null ||
    data?.contentRemoved != null ||
    data?.imageRemovalId != null ||
    data?.removalId != null
  )
    return `${base}/perfil`;
  // Alerta de busca salva (ADR 35): o link reaplica a busca na tela de serviços.
  if (typeof data?.savedSearchId === 'number')
    return `${base}/servicos?busca=${data.savedSearchId}`;
  return `${base}/notificacoes`;
}

const PASSWORD_RESET_PREVIEW = 'Link de redefinição protegido.';
const PASSWORD_RESET_ERROR = 'Falha no envio do e-mail de redefinição.';

// Converte uma linha da email_outbox no formato que o painel do admin mostra. No e-mail de
// redefinição de senha, troca o texto e o erro por avisos fixos, para o link não aparecer.
function toAdminEmail(r: OutboxRow): AdminEmail {
  const isPasswordReset = r.template === 'password_reset';
  return {
    id: r.id,
    userId: r.user_id,
    to: r.to_email,
    subject: r.subject,
    template: r.template as MailTemplate,
    text: isPasswordReset ? PASSWORD_RESET_PREVIEW : r.text_body,
    status: r.status as AdminEmail['status'],
    provider: r.provider,
    error: isPasswordReset && r.error !== null ? PASSWORD_RESET_ERROR : r.error,
    sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export const mailService = {
  /** Há provedor ativo? (MAIL_PROVIDER != off) */
  enabled(): boolean {
    return activeMailProvider() !== null;
  },

  /**
   * Renderiza, registra na caixa de saída e entrega pelo provedor ativo. Melhor esforço:
   * nunca lança (um e-mail que falhou não pode derrubar um cadastro ou um pagamento).
   * Devolve o id na caixa de saída, ou null se o envio está desligado. Quem precisa saber se o
   * provedor aceitou usa `deliver`: o id existe mesmo quando o envio falhou.
   */
  async send(params: {
    userId: number | null;
    to: string;
    template: MailTemplate;
    vars: TemplateVars;
    /** RN-026: conferir a conta sob trava na persistência da nota privada. */
    requireActiveUser?: boolean;
  }): Promise<number | null> {
    return (await this.deliver(params)).id;
  },

  /** Como `send`, dizendo também se o provedor aceitou a mensagem (ADR 55). */
  async deliver(params: {
    userId: number | null;
    to: string;
    template: MailTemplate;
    vars: TemplateVars;
    requireActiveUser?: boolean;
  }): Promise<{ id: number | null; delivered: boolean }> {
    // 1. Sem provedor (MAIL_PROVIDER=off): não registra nem envia
    const provider = activeMailProvider();
    if (!provider) return { id: null, delivered: false };
    let id: number | null = null;
    let delivered = false;
    try {
      // 2. Monta o e-mail pelo modelo e grava na caixa de saída (com trava, se pedir conta ativa)
      const mail = renderEmail(params.template, params.vars);
      const isPasswordReset = params.template === 'password_reset';
      // A caixa de saída registra a entrega. A credencial de uso único vai só ao provedor.
      const draft = {
        userId: params.userId,
        to: params.to,
        subject: mail.subject,
        template: params.template,
        text: isPasswordReset ? PASSWORD_RESET_PREVIEW : mail.text,
        html: isPasswordReset ? '' : mail.html,
        provider: provider.name,
      };
      id = params.requireActiveUser
        ? params.userId === null
          ? null
          : await mailRepository.createIfActive({ ...draft, userId: params.userId })
        : await mailRepository.create(draft);
      if (id === null) return { id: null, delivered: false };
      // 3. Entrega pelo provedor; se falhar, tenta marcar 'failed' na caixa de saída
      try {
        await provider.send({ to: params.to, ...mail });
        delivered = true;
      } catch (err) {
        logger.warn(
          { err: isPasswordReset ? undefined : err, to: params.to, template: params.template },
          'envio de e-mail falhou',
        );
        try {
          const error = isPasswordReset
            ? PASSWORD_RESET_ERROR
            : err instanceof Error
              ? err.message
              : String(err);
          await mailRepository.markFailed(id, error);
        } catch (markErr) {
          // A linha existe, mas a falha não coube nela: fica 'queued', nem sent nem failed.
          logger.warn(
            { err: markErr, id, template: params.template },
            'e-mail não enviado, e a falha não foi anotada na caixa de saída',
          );
        }
      }
      // O provedor aceitou: é entrega, mesmo que a caixa de saída não consiga registrar (senão
      // quem reenvia em falha — o relatório da moderação — mandaria de novo o que já saiu).
      if (delivered) {
        try {
          await mailRepository.markSent(id);
        } catch (err) {
          logger.warn(
            { err, template: params.template },
            'e-mail enviado, mas não marcado como enviado',
          );
        }
      }
    } catch (err) {
      logger.warn({ err, template: params.template }, 'não foi possível registrar o e-mail');
    }
    return { id, delivered };
  },

  // GET /admin/emails: os últimos e-mails da caixa de saída (de um usuário, se vier o userId).
  async listRecent(limit: number, userId: number | null): Promise<AdminEmail[]> {
    return (await mailRepository.listRecent(limit, userId)).map(toAdminEmail);
  },
};
