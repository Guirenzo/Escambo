import type { CancelStage, QuietPassCategory } from '@escambo/types';
import { revisionsLeft } from './deadline-grace';

/**
 * Os avisos do prazo, palavra por palavra (ADR 56 e 57). Puros: quem emite decide o estado e o
 * fuso e passa os instantes já formatados no fuso de quem lê; aqui fica o que cada aviso diz. O que
 * importa (até quando, e o que fazer) vem primeiro, porque o aviso no aparelho corta o corpo em 120
 * caracteres; o prazo original fica no fim. Só a cópia do aviso de atraso a quem entrega pode sair
 * durante o "não perturbe" (categoria 'deadline'): depois da recusa ou da expiração de um pedido
 * sobram sempre pelo menos 6 h de dia, e a revisão não tem mais carência.
 */

export interface NoticeParams {
  type: string;
  title: string;
  body: string | null;
  data: { contractId: number; milestoneId?: number; disputeId?: number };
}

export interface DeadlineNotice {
  params: NoticeParams;
  /** Pode sair durante o silêncio de quem marcou (ADR 56); ausente = espera o fim da janela. */
  passCategory?: QuietPassCategory;
}

/** "R$ 1.234,50", com espaço comum (o Intl põe um espaço inseparável depois do R$). */
export const brl = (v: number): string =>
  new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' })
    .format(v)
    .replace(/\u00a0/g, ' ');

/** "o marco «A»", "os marcos «A» e «B»", "os marcos «A», «B» e «C»", ou "4 marcos". */
export function milestoneList(titles: string[]): string {
  const q = titles.map((t) => `«${t}»`);
  if (q.length === 1) return `o marco ${q[0]}`;
  if (q.length > 3) return `${q.length} marcos`;
  return `os marcos ${q.slice(0, -1).join(', ')} e ${q.at(-1)}`;
}

/** O que falta a quem entrega, com ou sem a extensão ainda possível. */
export interface WorkFacts {
  byMilestones: boolean;
  /** Títulos dos marcos financiados nunca entregues. */
  missing: string[];
  /** Pedidos de extensão que ainda cabem. */
  requestsLeft: number;
}

// O que quem entrega deve fazer agora, em texto: entregar (ou os marcos que faltam) e,
// se ainda cabe, pedir a extensão.
function action(w: WorkFacts): string {
  const ask = w.requestsLeft > 0 ? ' ou peça a extensão' : '';
  if (w.byMilestones) return `entregue ${milestoneList(w.missing)}${ask}`;
  return w.requestsLeft > 0 ? 'entregue ou peça a extensão' : 'registre a entrega';
}

// Frase final sobre pedidos de extensão restantes: um, nenhum, ou nada a dizer.
function requestsNote(left: number): string {
  if (left === 1) return ' Você ainda pode fazer mais um pedido.';
  if (left === 0) return ' Não há mais pedido de extensão.';
  return '';
}

// ---------- Prazo vencido (RN-029, fase 1) ----------

export interface OverdueFacts extends WorkFacts {
  contractId: number;
  title: string;
  /** Prazo original, no fuso de quem lê ("25/09/2026"). */
  deadline: string;
  /** Fim da carência, no fuso de quem lê ("sáb, 26/09 às 09:00"). */
  limit: string;
  /** A extensão já foi aceita uma vez. */
  extensionAccepted: boolean;
  /** O cliente já pode cancelar com reembolso integral (nenhum marco entregue em aberto). */
  cancelOpen: boolean;
  /** Marcos já entregues e marcos no total (por marcos). */
  delivered: number;
  total: number;
}

/** Cópia de quem entrega: sai sempre no silêncio de quem marcou (ADR 56). */
export function overdueFreelancerNotice(f: OverdueFacts): DeadlineNotice {
  const partial = f.byMilestones && f.delivered > 0;
  const cancel = f.cancelOpen
    ? ` O cliente já pode cancelar ${partial ? 'o que falta ' : ''}com reembolso integral.`
    : '';
  const note = f.extensionAccepted
    ? ' A extensão já foi usada.'
    : f.requestsLeft === 0
      ? ' Não há mais pedido de extensão.'
      : '';
  return {
    params: {
      type: 'contract_overdue',
      title: `Prazo estourado: ${f.title}`,
      body: `Até ${f.limit}: ${action(f)}, senão a disputa abre sozinha.${cancel}${note} O prazo era ${f.deadline}.`,
      data: { contractId: f.contractId },
    },
    passCategory: 'deadline',
  };
}

/** Cópia do cliente: nunca sai no silêncio. Nunca diz "não houve entrega" se houve marco entregue. */
export function overdueClientNotice(f: OverdueFacts): DeadlineNotice {
  let situation = ' e não houve entrega';
  let option = f.cancelOpen ? 'Se preferir, cancele com reembolso integral. ' : '';
  if (f.byMilestones) {
    if (f.delivered === 0) {
      situation = ' e nenhum marco foi entregue';
    } else {
      const verb = f.missing.length > 1 ? 'faltam' : 'falta';
      situation = `: ${f.delivered} de ${f.total} marcos entregues; ${verb} ${milestoneList(f.missing)}`;
      option = f.cancelOpen ? 'Se preferir, cancele o que falta com reembolso integral. ' : '';
    }
  }
  const missing = f.byMilestones ? 'as entregas que faltam' : 'entrega';
  return {
    params: {
      type: 'contract_overdue',
      title: `Prazo estourado: ${f.title}`,
      body: `Sem ${missing} nem extensão aceita até ${f.limit}, a disputa abre sozinha. ${option}O prazo era ${f.deadline}${situation}.`,
      data: { contractId: f.contractId },
    },
  };
}

// ---------- Extensão de prazo (RN-028) ----------

// Aviso ao cliente: o freelancer pediu mais prazo; diz até quando responder, a data e o motivo.
export function extensionRequestedNotice(f: {
  contractId: number;
  title: string;
  /** Até quando o cliente responde, no fuso dele. */
  respondBy: string;
  /** Data pedida, no fuso dele. */
  proposed: string;
  reason: string;
}): DeadlineNotice {
  return {
    params: {
      type: 'deadline_extension_requested',
      title: `Pedido de extensão: ${f.title}`,
      body: `Responda até ${f.respondBy}: novo prazo proposto ${f.proposed}. Sem resposta, o pedido expira e vale o prazo atual. Motivo: ${f.reason}`,
      data: { contractId: f.contractId },
    },
  };
}

// Aviso ao freelancer: o cliente aceitou a extensão; diz o novo prazo e que não há outra.
export function extensionAcceptedNotice(f: {
  contractId: number;
  title: string;
  /** Só o dia do novo prazo, para o título ("qua, 07/10"). */
  day: string;
  /** O novo prazo inteiro, no fuso de quem entrega (ADR 58). */
  deadline: string;
}): DeadlineNotice {
  return {
    params: {
      type: 'deadline_extension_accepted',
      title: `Extensão aceita: novo prazo ${f.day}`,
      body: `${f.title}: o novo prazo é ${f.deadline}; não há outra extensão nesta contratação.`,
      data: { contractId: f.contractId },
    },
  };
}

/**
 * Onde o prazo está quando o pedido é decidido: 'future' ainda não venceu; 'due' venceu e o aviso
 * de atraso ainda não saiu; 'grace' o aviso saiu e a carência volta a correr até `limit`.
 */
export interface DecisionFacts extends WorkFacts {
  contractId: number;
  title: string;
  deadline: string;
  phase: 'future' | 'due' | 'grace';
  /** grace: fim da carência. */
  limit: string | null;
  /** due: quando o aviso sai e quando a disputa abriria. */
  noticeAt: string | null;
  mediationAt: string | null;
}

// Corpo do aviso depois de recusa ou expiração do pedido, conforme a fase do prazo
// (grace, due ou future). lead vai no começo e tail antes da nota de pedidos restantes.
function afterDecision(f: DecisionFacts, lead: string, tail = ''): string {
  const left = requestsNote(f.requestsLeft);
  if (f.phase === 'grace') {
    return `${lead}Até ${f.limit}: ${action(f)}, senão a disputa abre sozinha. O prazo era ${f.deadline}.${tail}${left}`;
  }
  if (f.phase === 'due') {
    const missing = f.byMilestones ? 'Sem as entregas que faltam' : 'Sem entrega';
    return `${lead}${missing} nem extensão aceita, a disputa abre a partir de ${f.mediationAt}; o aviso de atraso sai a partir de ${f.noticeAt}. O prazo era ${f.deadline}.${tail}${left}`;
  }
  return `${lead}Vale o prazo atual, ${f.deadline}.${tail}${left}`;
}

/** Recusa: sem categoria (sobram pelo menos 6 h de dia para agir). */
export function extensionDeclinedNotice(f: DecisionFacts): DeadlineNotice {
  return {
    params: {
      type: 'deadline_extension_declined',
      title: f.phase === 'future' ? 'Extensão de prazo recusada' : `Extensão recusada: ${f.title}`,
      body:
        f.phase === 'future'
          ? `${f.title}: vale o prazo atual, ${f.deadline}.${requestsNote(f.requestsLeft)}`
          : afterDecision(f, f.phase === 'grace' ? 'Prazo vencido. ' : ''),
      data: { contractId: f.contractId },
    },
  };
}

/** Pedido sem resposta até a hora dita: vale como recusa. Cópia de quem entrega. */
export function extensionExpiredFreelancerNotice(
  f: DecisionFacts & { respondBy: string },
): DeadlineNotice {
  return {
    params: {
      type: 'deadline_extension_expired',
      title: `Pedido de extensão sem resposta: ${f.title}`,
      body: afterDecision(f, '', ` O cliente não respondeu até ${f.respondBy}.`),
      data: { contractId: f.contractId },
    },
  };
}

/** Cópia do cliente: o pedido que ele não respondeu expirou. */
export function extensionExpiredClientNotice(f: {
  contractId: number;
  title: string;
  respondBy: string;
  proposed: string;
  deadline: string;
}): DeadlineNotice {
  return {
    params: {
      type: 'deadline_extension_expired',
      title: `Pedido de extensão expirou: ${f.title}`,
      body: `Sem a sua resposta até ${f.respondBy}, o pedido de novo prazo, ${f.proposed}, expirou e vale o prazo atual, ${f.deadline}.`,
      data: { contractId: f.contractId },
    },
  };
}

// ---------- Disputa automática (RN-029, fase 2) ----------

// Aviso às duas partes: a disputa abriu sozinha porque o prazo estourou sem entrega.
export function autoDisputeNotice(f: {
  contractId: number;
  disputeId: number;
  title: string;
  limit: string;
  /** Por marcos, algum marco foi entregue. */
  partial?: boolean;
}): DeadlineNotice {
  const missing = f.partial ? 'sem os marcos que faltavam' : 'sem entrega';
  return {
    params: {
      type: 'dispute_opened',
      title: 'Disputa aberta automaticamente: prazo estourado',
      body: `${f.title}: ${missing} nem extensão aceita até ${f.limit}, a disputa abriu e a mediação do Escambo decide sobre o valor.`,
      data: { contractId: f.contractId, disputeId: f.disputeId },
    },
  };
}

/**
 * O que a mediação lê. O prazo vem como dia, com o horário de quem entrega; o aviso e o limite, em
 * horário de Brasília. Começa sempre por "Aberta automaticamente".
 */
export function autoDisputeDescription(f: {
  deadline: string;
  noticeAt: string;
  limit: string;
  delivered: string[] | null;
  missing: string[] | null;
}): string {
  const milestones =
    f.delivered && f.missing
      ? ` Marcos entregues: ${f.delivered.length > 0 ? f.delivered.map((t) => `«${t}»`).join(', ') : 'nenhum'}; sem entrega: ${f.missing.map((t) => `«${t}»`).join(', ')}.`
      : '';
  const partial = !!f.delivered && f.delivered.length > 0;
  return partial
    ? `Aberta automaticamente pela plataforma (RN-029): o prazo de entrega, ${f.deadline}, venceu com marcos nunca entregues, o aviso saiu em ${f.noticeAt} e, até ${f.limit}, eles não foram entregues nem houve extensão aceita. O aviso e o limite estão em horário de Brasília.${milestones}`
    : `Aberta automaticamente pela plataforma (RN-029): o prazo de entrega, ${f.deadline}, venceu sem entrega, o aviso saiu em ${f.noticeAt} e, até ${f.limit}, não houve entrega nem extensão aceita. O aviso e o limite estão em horário de Brasília.${milestones}`;
}

// ---------- Marco atrasado (só marco nunca entregue) ----------

// Os dois avisos de marco atrasado (freelancer e cliente), cada um com a data no seu fuso.
export function milestoneOverdueNotices(f: {
  contractId: number;
  milestoneId: number;
  title: string;
  contractTitle: string;
  /** Prazo do marco, no fuso de cada um. */
  dueFreelancer: string;
  dueClient: string;
}): { freelancer: DeadlineNotice; client: DeadlineNotice } {
  const data = { contractId: f.contractId, milestoneId: f.milestoneId };
  return {
    freelancer: {
      params: {
        type: 'milestone_overdue',
        title: `Marco atrasado: ${f.title}`,
        body: `${f.contractTitle}: o prazo deste marco era ${f.dueFreelancer}. Entregue o marco ou combine com o cliente pelo chat.`,
        data,
      },
    },
    client: {
      params: {
        type: 'milestone_overdue',
        title: `Marco atrasado: ${f.title}`,
        body: `${f.contractTitle}: o prazo deste marco era ${f.dueClient} e ele não foi entregue. É o prazo da contratação que abre a disputa automática.`,
        data,
      },
    },
  };
}

// ---------- Proposta, entrega e revisão ----------

// Aviso ao freelancer de nova proposta: título, prazo de entrega e até quando responder.
export function proposalNotice(f: {
  contractId: number;
  title: string;
  /** Prazo de entrega, no fuso de quem entrega; null sem prazo. */
  deadline: string | null;
  /** Até quando responder. */
  respondBy: string | null;
}): DeadlineNotice {
  const deadline = f.deadline ? ` Prazo de entrega: ${f.deadline}.` : '';
  const respond = f.respondBy
    ? ` Responda até ${f.respondBy}: aceite, recuse ou faça uma contraproposta.`
    : '';
  return {
    params: {
      type: 'contract_proposal',
      title: 'Nova proposta de contratação',
      body: `${f.title}.${deadline}${respond}`,
      data: { contractId: f.contractId },
    },
  };
}

// Os dois avisos da proposta (oferta 1) que expirou sem resposta do freelancer; em dinheiro,
// o do cliente diz que a reserva voltou. Usado pelo offerExpiredNotices (offer-notices.ts).
export function proposalExpiredNotices(f: {
  contractId: number;
  title: string;
  cash: boolean;
  /** Até quando o freelancer tinha para responder, no fuso de cada um. */
  untilClient: string;
  untilFreelancer: string;
}): { client: DeadlineNotice; freelancer: DeadlineNotice } {
  const data = { contractId: f.contractId };
  return {
    client: {
      params: {
        type: 'contract_expired',
        title: 'Sua proposta expirou sem resposta',
        body: `${f.title}: o freelancer não respondeu até ${f.untilClient}.${f.cash ? ' O valor reservado voltou para a sua carteira.' : ''}`,
        data,
      },
    },
    freelancer: {
      params: {
        type: 'contract_expired',
        title: 'Uma proposta expirou',
        body: `${f.title}: sem resposta até ${f.untilFreelancer}, a proposta foi encerrada.`,
        data,
      },
    },
  };
}

interface DeliveryReviewFacts {
  revisionLimit?: number | null;
  revisionsUsed?: number;
  /** null se já aberta; ausente conserva o aviso anterior em consumidores antigos. */
  disputeFrom?: string | null;
}

// Texto do que o cliente pode fazer com a entrega (aprovar, pedir revisão, abrir disputa) e até
// quando; depois disso, aprovação automática. milestone troca "a entrega" por "o marco".
function deliveredResponse(
  f: DeliveryReviewFacts & { approvalDue: string },
  milestone = false,
): string {
  const left = revisionsLeft(f.revisionLimit ?? null, f.revisionsUsed ?? 0);
  const verbs = [
    'Aprove',
    ...(left !== 0 ? ['peça revisão'] : []),
    ...(f.disputeFrom == null ? ['abra disputa'] : []),
  ];
  const actions =
    verbs.length === 1 ? verbs[0]! : `${verbs.slice(0, -1).join(', ')} ou ${verbs.at(-1)}`;
  const dispute = f.disputeFrom
    ? ` A disputa abre a partir de ${f.disputeFrom}, se vocês não se acertarem pelo chat.`
    : '';
  const revisions =
    left === 1
      ? ' Resta 1 revisão sem custo.'
      : left === 0
        ? ` As ${f.revisionLimit} revisões sem custo já foram usadas: outra, só se o freelancer liberar.`
        : '';
  const unit = milestone ? 'o marco é aprovado' : 'a entrega é aprovada';
  return `${actions} até ${f.approvalDue}.${dispute}${revisions} Depois ${dispute || revisions ? `de ${f.approvalDue}` : 'disso'}, ${unit} automaticamente.`;
}

/** Quanto da mensagem da entrega vai no aviso: o começo; a mensagem inteira fica na Sala. */
export const DELIVERY_EXCERPT_MAX = 120;

/** O começo da mensagem numa linha só, cortado com reticências (o mesmo corte do aviso do chat). */
export function deliveryExcerpt(message: string, max = DELIVERY_EXCERPT_MAX): string {
  const text = message.replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Entrega única (RF-035): até quando o cliente responde vem primeiro (o aparelho corta o corpo em
 * 120 caracteres) e o começo da mensagem do freelancer fecha o corpo, como no aviso do marco.
 */
export function deliveredNotice(
  f: DeliveryReviewFacts & {
    contractId: number;
    title: string;
    approvalDue: string;
    message?: string;
  },
): DeadlineNotice {
  const excerpt = f.message ? deliveryExcerpt(f.message) : '';
  return {
    params: {
      type: 'contract_delivered',
      title: `Entrega registrada: ${f.title}`,
      body: `${deliveredResponse(f)}${excerpt ? ` Mensagem: ${excerpt}` : ''}`,
      data: { contractId: f.contractId },
    },
  };
}

// Aviso ao cliente: um marco foi entregue; diz até quando responder e traz a mensagem inteira.
export function milestoneDeliveredNotice(
  f: DeliveryReviewFacts & {
    contractId: number;
    milestoneId: number;
    milestone: string;
    approvalDue: string;
    message: string;
  },
): DeadlineNotice {
  return {
    params: {
      type: 'milestone_delivered',
      title: `Marco entregue: ${f.milestone}`,
      body: `${
        f.disputeFrom === undefined && f.revisionLimit === undefined
          ? `Aprove ou peça revisão até ${f.approvalDue}; depois disso, o marco é aprovado automaticamente.`
          : deliveredResponse(f, true)
      } Mensagem: ${f.message}`,
      data: { contractId: f.contractId, milestoneId: f.milestoneId },
    },
  };
}

/** Revisão da entrega única: aviso simples, sem categoria (depois da entrega o prazo não cobra). */
export function revisionNotice(f: {
  contractId: number;
  title: string;
  note: string | null;
  used?: number;
  limit?: number | null;
}): DeadlineNotice {
  return {
    params: {
      type: 'contract_revision',
      title: `Revisão pedida: ${f.title}`,
      body:
        f.limit == null
          ? f.note
          : `Revisão ${f.used} de ${f.limit} sem custo${f.used === f.limit ? ', a última incluída' : ''}. ${f.note ?? 'Sem detalhes: veja o chat.'}`,
      data: { contractId: f.contractId },
    },
  };
}

// Aviso ao freelancer: o cliente pediu revisão de um marco (qual revisão de quantas e a nota).
export function milestoneRevisionNotice(f: {
  contractId: number;
  milestoneId: number;
  title: string;
  used: number;
  limit: number | null;
  note: string | null;
}): DeadlineNotice {
  return {
    params: {
      type: 'milestone_revision',
      title: 'Revisão solicitada em um marco',
      body:
        f.limit === null
          ? f.note
          : `«${f.title}»: revisão ${f.used} de ${f.limit} sem custo${f.used === f.limit ? ', a última deste marco' : ''}.${f.note ? ` ${f.note}` : ''}`,
      data: { contractId: f.contractId, milestoneId: f.milestoneId },
    },
  };
}

// Aviso ao cliente: o freelancer liberou mais uma revisão sem custo (na entrega ou num marco).
export function revisionGrantedNotice(f: {
  contractId: number;
  title: string;
  milestoneId?: number;
  milestone?: string;
  approvalDue: string | null;
}): DeadlineNotice {
  const unit = f.milestoneId ? 'o marco é aprovado' : 'a entrega é aprovada';
  return {
    params: {
      type: 'contract_revision_granted',
      title: f.milestoneId
        ? `Mais uma revisão liberada no marco «${f.milestone}»`
        : `Mais uma revisão liberada: ${f.title}`,
      body: `O freelancer liberou mais uma revisão, sem custo. Peça pela Sala${f.approvalDue ? ` até ${f.approvalDue}; depois disso, ${unit} automaticamente` : ''}.`,
      data: { contractId: f.contractId, ...(f.milestoneId ? { milestoneId: f.milestoneId } : {}) },
    },
  };
}

// ---------- Cancelamento (RN-025, RN-026) ----------

/** O aviso à outra parte, conforme a etapa que foi liquidada. */
export function cancelledNotice(f: {
  contractId: number;
  title: string;
  by: 'client' | 'freelancer';
  stage: CancelStage;
  unit: 'BRL' | 'credits' | 'none';
  refundClient: number;
  releaseFreelancer: number;
  /** Só há prazo de acordo quando a desistência foi registrada (RN-026). */
  dropoutAgreementUntil?: string;
  /** Por marcos, algum marco foi entregue. */
  partial?: boolean;
}): DeadlineNotice {
  const data = { contractId: f.contractId };
  const barter = 'A contratação fazia parte de uma troca; a troca segue o próprio fluxo.';
  if (f.by === 'freelancer') {
    const body =
      f.unit === 'none'
        ? barter
        : f.unit === 'credits'
          ? `Os ${f.refundClient} créditos voltaram para a sua carteira.`
          : `${brl(f.refundClient)} voltou para a sua carteira.`;
    return {
      params: {
        type: 'contract_cancelled',
        title: `O freelancer desistiu: ${f.title}`,
        body: f.dropoutAgreementUntil
          ? `${body} Se combinaram a desistência, confirme na Sala até ${f.dropoutAgreementUntil}: ela deixará de contar no perfil do freelancer.`
          : body,
        data,
      },
    };
  }
  if (f.stage === 'proposal') {
    return {
      params: {
        type: 'contract_cancelled',
        title: `Proposta retirada: ${f.title}`,
        body: 'O cliente cancelou a proposta antes do aceite.',
        data,
      },
    };
  }
  const split = `${brl(f.releaseFreelancer)} foi liberado na sua carteira e ${brl(f.refundClient)} voltou ao cliente (reembolso de 50%).`;
  const bodies: Record<CancelStage, string> = {
    proposal: '',
    withdrawal: '',
    overdue: f.partial
      ? `O prazo tinha vencido com marcos nunca entregues: ${brl(f.refundClient)}, o que faltava, voltou ao cliente.`
      : `O prazo tinha vencido sem entrega: ${brl(f.refundClient)} voltou ao cliente.`,
    early: split,
    no_deadline: split,
    late: `${brl(f.releaseFreelancer)} foi liberado na sua carteira: mais da metade do tempo até o prazo já tinha passado.`,
    credits: `Os ${f.refundClient} créditos em garantia voltaram ao cliente.`,
    barter,
  };
  return {
    params: {
      type: 'contract_cancelled',
      title: `Contratação cancelada pelo cliente: ${f.title}`,
      body: bodies[f.stage],
      data,
    },
  };
}
