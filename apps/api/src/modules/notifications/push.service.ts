import { DEADLINE_FIRST_TYPES } from './deadline-types';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { pushRepository } from './push.repository';
import {
  activePushProvider,
  vapidKeys,
  type PushPayload,
  type PushResult,
  type PushSendOptions,
} from './push.provider';
import { EMAILED_NOTIFICATION_TYPES } from '../mail/mail.service';
import { authFacade } from '../auth/auth.facade';
import { notificationsRepository } from './notifications.repository';
import { timezoneOf } from '../../utils/timezone';
import type { QuietPassCategory } from '@escambo/types';
import { pushTiming, pushTtlSeconds, quietPassOf, quietWindowOf } from './quiet-hours';

/**
 * Avisos push no navegador (ADR 52): a assinatura de cada aparelho é a preferência, e o envio
 * acompanha a notificação in-app. Nunca lança: push é o canal que pode falhar sem estragar nada.
 */

/** Tipos que valem uma batida no aparelho: os mesmos do e-mail (ADR 27), sem o ruído do dia a dia. */
export const PUSHED_NOTIFICATION_TYPES = EMAILED_NOTIFICATION_TYPES;

/**
 * Categoria com que cada tipo PODE sair durante o silêncio (ADR 56); null = nunca sai. Todos os
 * tipos que viram push, nem um a mais: tipo novo sem classificação quebra o teste. Quem emite
 * afirma a categoria depois de olhar papel e estado; aqui só se confere o par.
 * Critério para entrar (as três): o sistema age sozinho, sem volta, sobre dinheiro ou contrato de
 * quem recebe; quem recebe consegue evitar pelo celular, em minutos; e esperar o fim da janela
 * tira dele parte do tempo para agir.
 * ADR 57: só o aviso de atraso a quem entrega continua. A revisão não tem mais carência (depois
 * da entrega o prazo não cobra), e a recusa ou a expiração do pedido dão sempre pelo menos 6 h de
 * dia até a disputa: nenhum dos dois tira tempo de quem dorme.
 */
export const QUIET_PASS_BY_TYPE: Readonly<Record<string, QuietPassCategory | null>> = {
  contract_overdue: 'deadline',
  deadline_extension_declined: null,
  deadline_extension_expired: null,
  contract_revision: null,
  contract_revision_granted: null,
  contract_proposal: null,
  contract_counter_offer: null,
  contract_accepted: null,
  contract_rejected: null,
  contract_delivered: null,
  contract_completed: null,
  contract_cancelled: null,
  contract_expired: null,
  deadline_extension_requested: null,
  deadline_extension_accepted: null,
  milestone_delivered: null,
  milestone_approved: null,
  milestone_revision: null,
  milestone_overdue: null,
  saved_search_match: null,
  dispute_opened: null,
  dispute_resolved: null,
  barter_proposed: null,
  barter_accepted: null,
  barter_completed: null,
  barter_disputed: null,
  deposit_confirmed: null,
  withdrawal_completed: null,
  withdrawal_failed: null,
  export_ready: null,
  deletion_rejected: null,
  review_received: null,
  content_removed: null,
  appeal_decided: null,
  dropout_decided: null,
  support_reply: null,
  support_resolved: null,
  // ADR 58: lembretes, aprovação automática e revisão parada esperam o fim da janela.
  contract_proposal_reminder: null,
  contract_counter_offer_reminder: null,
  contract_deadline_reminder: null,
  contract_approval_reminder: null,
  contract_extension_reminder: null,
  contract_revision_stalled: null,
  contract_auto_approved: null,
};

/** A categoria afirmada vale para este tipo? Qualquer outra coisa (inclusive chaves do protótipo) não. */
export function passCategoryFor(
  type: string,
  claimed: QuietPassCategory | null | undefined,
): QuietPassCategory | null {
  return claimed != null &&
    Object.hasOwn(QUIET_PASS_BY_TYPE, type) &&
    QUIET_PASS_BY_TYPE[type] === claimed
    ? claimed
    : null;
}

/** Tipo que anuncia prazo: vem primeiro no resumo do fim do silêncio (ADR 56 e 57). */
const announcesDeadline = (type: string | undefined): boolean =>
  type != null &&
  ((Object.hasOwn(QUIET_PASS_BY_TYPE, type) && QUIET_PASS_BY_TYPE[type] !== null) ||
    DEADLINE_FIRST_TYPES.has(type));

// Lê o supportTicketId do `data` da notificação; null se não vier um inteiro positivo.
const supportTicketIdOf = (data: Record<string, unknown> | null | undefined): number | null => {
  const id = data?.supportTicketId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** Para onde a notificação leva quando a pessoa toca no aviso. */
export function pushUrl(type: string, data: Record<string, unknown> | null | undefined): string {
  const supportTicketId = supportTicketIdOf(data);
  if (supportTicketId !== null) {
    return data?.supportAdmin === true
      ? `/admin?ticket=${supportTicketId}#suporte`
      : `/suporte?ticket=${supportTicketId}`;
  }
  if (type.startsWith('dropout_')) return '/perfil#desistencias';
  const contractId = data?.contractId;
  if (typeof contractId === 'number' || typeof contractId === 'string') {
    return `/contratos/${contractId}`;
  }
  if (type.startsWith('barter_')) return '/trocas';
  if (type.startsWith('withdrawal_') || type.startsWith('deposit_')) return '/carteira';
  if (type === 'saved_search_match') return '/servicos';
  return '/notificacoes';
}

/** Corte no corpo do aviso: o sistema já corta, e cortar aqui deixa o texto previsível. */
export const trimBody = (body: string | null | undefined, max = 120): string => {
  const text = (body ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
};

/** O assunto do aviso: dois avisos do mesmo assunto se substituem no aparelho. */
const TARGET_KEYS = [
  'supportTicketId',
  'contractId',
  'disputeId',
  'barterId',
  'savedSearchId',
  'withdrawalId',
  'paymentId',
  'reviewId',
  'removalId',
  'dropoutId',
] as const;

// Monta o que vai para o aparelho: título, corpo cortado, link de destino e a etiqueta (tag),
// que vem do assunto (primeira chave de TARGET_KEYS presente no `data`) ou do id do aviso.
export function buildPayload(
  params: {
    type: string;
    title: string;
    body?: string | null;
    data?: Record<string, unknown> | null;
    /** Id da notificação in-app: vira a etiqueta quando o aviso não tem assunto próprio. */
    notificationId?: number;
  },
  opts: { ownTag?: boolean } = {},
): PushPayload {
  const target = TARGET_KEYS.map((key) =>
    key === 'supportTicketId' ? supportTicketIdOf(params.data) : params.data?.[key],
  ).find((value) => typeof value === 'number' || typeof value === 'string');
  // Sem assunto, cada aviso fica com etiqueta própria: um não apaga o outro no aparelho. O que sai
  // durante o silêncio (ADR 56) também: o mesmo tipo se repete na mesma contratação (nova recusa,
  // nova revisão), e trocar um aviso de mesma etiqueta não alerta de novo no Chrome nem no Firefox
  // (renotify só o Chrome respeita, e exigiria um service worker novo).
  const subject = target != null ? `${params.type}:${String(target)}` : null;
  const own = `n${params.notificationId ?? 0}`;
  const tag =
    subject === null ? `${params.type}:${own}` : opts.ownTag ? `${subject}:${own}` : subject;
  return {
    title: params.title,
    body: trimBody(params.body),
    url: pushUrl(params.type, params.data),
    tag,
  };
}

/**
 * O push único do fim do silêncio quando ficou mais de um aviso (ADR 54): título fixo, corpo com
 * os primeiros títulos, etiqueta fixa (um resumo substitui o anterior no aparelho). Os tipos de
 * prazo vêm primeiro (ADR 56) — inclusive os que não pedem ação —, na ordem de chegada dentro de
 * cada grupo: o aviso das 00:03 não some atrás de alertas das 22 h.
 */
export function quietSummaryPayload(
  items: readonly { title: string; type?: string }[],
): PushPayload {
  const ordered = [
    ...items.filter((i) => announcesDeadline(i.type)),
    ...items.filter((i) => !announcesDeadline(i.type)),
  ];
  const titles = ordered
    .slice(0, 3)
    .map((i) => i.title)
    .join(' · ');
  return {
    title: 'Enquanto você estava em silêncio',
    body: trimBody(`${items.length} avisos ficaram por ver: ${titles}`),
    url: '/notificacoes',
    tag: 'quiet_summary',
  };
}

export const pushService = {
  /**
   * Chave pública para o navegador assinar; muda se o processo subir sem chaves fixas. Com o canal
   * desligado não há chave: a tela usa isso para explicar em vez de oferecer um botão sem efeito.
   */
  publicKey(): string {
    return env.PUSH_PROVIDER === 'off' ? '' : vapidKeys().publicKey;
  },

  // POST /notifications/push: grava a assinatura deste aparelho na conta (ou atualiza as chaves).
  async subscribe(
    userId: number,
    sub: { endpoint: string; p256dh: string; auth: string },
  ): Promise<void> {
    await pushRepository.upsert({ userId, ...sub });
  },

  // DELETE /notifications/push: apaga a assinatura deste aparelho; false se não era desta conta.
  async unsubscribe(userId: number, endpoint: string): Promise<boolean> {
    return pushRepository.remove(userId, endpoint);
  },

  /** Este aparelho recebe avisos desta conta? (o navegador pode ter assinatura de outra) */
  subscribed(userId: number, endpoint: string): Promise<boolean> {
    return pushRepository.belongsTo(userId, endpoint);
  },

  /** Quantos aparelhos desta conta recebem push agora. */
  devices(userId: number): Promise<number> {
    return pushRepository.countForUser(userId);
  },

  /**
   * Envia para todos os aparelhos da conta. Assinatura que o serviço de push recusa por não
   * existir mais é apagada na hora, então a lista não acumula aparelho morto. Cada aparelho é
   * isolado: o que dá errado com um fica no log e não impede os seguintes. A contagem é o que o
   * serviço de push respondeu, mesmo que a anotação na assinatura falhe depois.
   */
  async send(
    userId: number,
    payload: PushPayload,
    opts: PushSendOptions = {},
  ): Promise<{ sent: number; removed: number; failed: number }> {
    // 1. Canal desligado não envia nada; senão pega o provedor e os aparelhos da conta.
    if (env.PUSH_PROVIDER === 'off') return { sent: 0, removed: 0, failed: 0 };
    const provider = activePushProvider();
    const subs = await pushRepository.listForUser(userId);
    let sent = 0;
    let removed = 0;
    let failed = 0;
    // 2. Para cada aparelho: tenta entregar e conta o resultado (enviado, removido ou falhou).
    for (const sub of subs) {
      let result: PushResult;
      try {
        result = await provider.send(
          { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth_key },
          payload,
          opts,
        );
      } catch (err) {
        // O provedor não deveria lançar; se lançar, é tentativa perdida deste aparelho.
        logger.warn({ err, subscriptionId: sub.id }, 'push: o provedor lançou ao entregar');
        result = 'failed';
      }
      if (result === 'sent') sent += 1;
      else if (result === 'gone') removed += 1;
      else failed += 1;
      // 3. Anota na assinatura: entrega aceita, apaga a que não existe mais ou guarda o erro.
      try {
        if (result === 'sent') await pushRepository.markSent(sub.id);
        else if (result === 'gone') await pushRepository.removeById(sub.id);
        else await pushRepository.markError(sub.id, `provedor ${provider.name}`);
      } catch (err) {
        logger.warn(
          { err, subscriptionId: sub.id, result },
          'push: resultado do aparelho não anotado na assinatura',
        );
      }
    }
    return { sent, removed, failed };
  },

  /** Acompanha a notificação in-app (best-effort): só os tipos que valem uma batida. */
  async notify(
    userId: number,
    params: {
      type: string;
      title: string;
      body?: string | null;
      data?: Record<string, unknown> | null;
      notificationId?: number;
      /** Categoria afirmada por quem emite (ADR 56); só vale se o par (tipo, categoria) está no mapa. */
      passCategory?: QuietPassCategory;
      /** Etiqueta própria no aparelho: o aviso não troca calado um anterior da mesma contratação (ADR 58). */
      ownTag?: boolean;
    },
    now: Date = new Date(),
  ): Promise<void> {
    if (env.PUSH_PROVIDER === 'off') return;
    try {
      if (!PUSHED_NOTIFICATION_TYPES.has(params.type)) return;
      // Avisos opcionais não entregam conteúdo a banidos/excluídos; suspenso mantém consulta.
      const user = await authFacade.findById(userId);
      if (!user || user.deleted_at || user.status === 'banned') return;
      const zone = timezoneOf(user.timezone);
      const window = quietWindowOf(user.push_quiet_start, user.push_quiet_end);
      const category = passCategoryFor(params.type, params.passCategory);
      if (params.passCategory != null && category === null) {
        logger.warn(
          { type: params.type, passCategory: params.passCategory },
          'categoria fora da lista do ADR 56 para este tipo: vai como aviso comum',
        );
      }
      // "Não perturbe" (ADR 54) com o que a pessoa deixa sair (ADR 56): uma decisão só, aqui, no
      // instante do evento. Dentro da janela, o que não foi liberado fica marcado como retido e o
      // resumo ao fim cobre; in-app, socket e e-mail já saíram. 21:59:59 sai, 22:00:00 fica.
      const timing = pushTiming({
        zone,
        window,
        now,
        category,
        allowed: quietPassOf(user.push_quiet_pass) ?? [],
      });
      if (timing.hold) {
        if (params.notificationId) {
          await notificationsRepository.markPushHeld(params.notificationId, now);
        }
        logger.debug({ userId, type: params.type }, 'push retido pela janela de silêncio');
        return;
      }
      if (timing.breaksQuiet) {
        // Sai no silêncio por escolha da pessoa: prioridade alta e etiqueta própria. Nunca recebe
        // push_held_at, então não conta no cartão nem volta no resumo.
        logger.debug({ userId, type: params.type }, 'push saiu no silêncio por escolha da pessoa');
        await this.send(userId, buildPayload(params, { ownTag: true }), {
          ttlSeconds: timing.ttlSeconds,
          urgency: 'high',
        });
        return;
      }
      await this.send(userId, buildPayload(params, { ownTag: params.ownTag === true }), {
        ttlSeconds: timing.ttlSeconds,
      });
    } catch (err) {
      logger.warn({ err, type: params.type }, 'push da notificação falhou');
    }
  },

  /**
   * Aviso de teste: fura o silêncio de propósito (ADR 54: é a pessoa apertando um botão olhando a
   * tela), independente da escolha do ADR 56; mas não fura o de um aparelho offline horas depois —
   * o TTL acaba no próximo início. Nunca vai com prioridade alta.
   */
  async sendTest(
    userId: number,
    now: Date = new Date(),
  ): Promise<{ sent: number; removed: number; failed: number }> {
    const user = await authFacade.findById(userId);
    const zone = timezoneOf(user?.timezone);
    const window = quietWindowOf(user?.push_quiet_start, user?.push_quiet_end);
    return this.send(
      userId,
      buildPayload({
        type: 'push_test',
        title: 'Tudo certo!',
        body: 'É assim que os avisos do Escambo vão chegar neste aparelho.',
      }),
      { ttlSeconds: pushTtlSeconds(zone, window, now) },
    );
  },

  /** Avisos retidos pelo silêncio, ainda por ver, que o resumo vai cobrir (ADR 54). */
  held(userId: number): Promise<number> {
    return notificationsRepository.countHeld(userId);
  },

  /** A conta entrega trabalho? Só ela vê a escolha do que sai no silêncio (ADR 56). */
  deliversWork(userId: number): Promise<boolean> {
    return pushRepository.deliversWork(userId);
  },
};
