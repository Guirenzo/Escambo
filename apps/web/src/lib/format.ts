import type {
  AvailabilityPeriod,
  AvailablePeriods,
  Contract,
  Deposit,
  DepositMethod,
} from '@escambo/types';

// Valor em reais no formato brasileiro: 1234.5 vira "R$ 1.234,50".
export const brl = (v: number): string =>
  v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Valor curto do eixo dos gráficos: "R$ 0", "R$ 800", "R$ 1,5 mil", "R$ 12 mil". */
export function brlAxis(v: number): string {
  if (v >= 1000) {
    return `R$ ${(v / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`;
  }
  return `R$ ${v.toLocaleString('pt-BR', { maximumFractionDigits: v < 10 ? 2 : 0 })}`;
}

const MONTH_SHORT = [
  'jan',
  'fev',
  'mar',
  'abr',
  'mai',
  'jun',
  'jul',
  'ago',
  'set',
  'out',
  'nov',
  'dez',
];

/**
 * Rótulo curto de um período no eixo dos gráficos: o mês pelo nome ("nov"), com o ano no primeiro
 * e em janeiro ("nov/25", "jan/26"); dia e semana (a segunda) como "14/09".
 */
export function axisLabel(bucket: string, first = false): string {
  if (bucket.length === 7) {
    const month = Number(bucket.slice(5, 7)) - 1;
    const name = MONTH_SHORT[month] ?? bucket;
    return first || month === 0 ? `${name}/${bucket.slice(2, 4)}` : name;
  }
  return `${bucket.slice(8, 10)}/${bucket.slice(5, 7)}`;
}

// Data de um ISO no formato brasileiro (dd/mm/aaaa), no fuso do navegador.
export const dt = (iso: string): string => new Date(iso).toLocaleDateString('pt-BR');

/**
 * "2026-09-25" → "25/09/2026", sem passar por Date: uma data sem hora é lida como meia-noite UTC
 * e, em qualquer fuso do Brasil, `dt` mostraria o dia anterior (datas dos documentos legais).
 */
export const dayLabel = (isoDay: string): string => {
  const [y, m, d] = isoDay.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

/** "< 1 min", "35 min", "3 h", "2 d 4 h": tempo até decidir no painel de moderação (ADR 47); null é "—". */
export function durationLabel(hours: number | null): string {
  if (hours === null) return '—';
  if (hours < 1) {
    const minutes = Math.round(hours * 60);
    return minutes < 1 ? '< 1 min' : `${minutes} min`;
  }
  const whole = Math.round(hours);
  if (whole < 48) return `${whole} h`;
  const days = Math.floor(whole / 24);
  const rest = whole - days * 24;
  return rest > 0 ? `${days} d ${rest} h` : `${days} d`;
}

/** Fração de 0 a 1 como "67%"; null é "—". */
export const percentLabel = (ratio: number | null): string =>
  ratio === null ? '—' : `${Math.round(ratio * 100)}%`;

/** As horas que a pessoa pode escolher para o resumo do dia (ADR 42), de 0 a 23. */
export const DIGEST_HOURS: readonly number[] = Array.from({ length: 24 }, (_, h) => h);

/** "08:00": a hora do resumo do dia como aparece na tela. */
export const digestHourLabel = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;

/** Primeiro nome do perfil ("Bruno" de "Bruno Silva"); sem perfil, a parte local do e-mail. */
export const displayName = (
  fullName: string | null | undefined,
  email: string | undefined,
): string => fullName?.trim().split(/\s+/)[0] || email?.split('@')[0] || '';

// Dia/mês e hora:minuto de um ISO (sem o ano), no fuso do navegador.
export const dtm = (iso: string): string =>
  new Date(iso).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

const DAY_MS = 86_400_000;

// Soma dias a uma data, em blocos de 24 h; com número negativo, volta no tempo.
export const addDays = (d: Date, days: number): Date => new Date(d.getTime() + days * DAY_MS);

/** Valor de um <input type="date"> (AAAA-MM-DD, no fuso local). */
export const dateInputValue = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const WEEKDAY_SHORT = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

/** "seg a sex" quando são dias seguidos; senão "seg, qua, sex". Vazio → ''. */
export function formatAvailableDays(days: number[] | null | undefined): string {
  if (!days || days.length === 0) return '';
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  const consecutive =
    sorted.length >= 3 && sorted.every((d, i) => i === 0 || d === sorted[i - 1]! + 1);
  return consecutive
    ? `${WEEKDAY_SHORT[sorted[0]!]} a ${WEEKDAY_SHORT[sorted[sorted.length - 1]!]}`
    : sorted.map((d) => WEEKDAY_SHORT[d]).join(', ');
}

export const PERIOD_ORDER: AvailabilityPeriod[] = ['morning', 'afternoon', 'evening'];
export const PERIOD_LABEL: Record<AvailabilityPeriod, string> = {
  morning: 'manhã',
  afternoon: 'tarde',
  evening: 'noite',
};

/** "manhã", "manhã e tarde", "manhã, tarde e noite" (sempre na ordem do dia). */
export function formatPeriods(periods: AvailabilityPeriod[]): string {
  const labels = PERIOD_ORDER.filter((p) => periods.includes(p)).map((p) => PERIOD_LABEL[p]);
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} e ${labels[labels.length - 1]}`;
}

/**
 * Dias + períodos (ADR 34): "seg a sex · manhã e tarde" quando todos os dias têm os mesmos
 * períodos; "seg a sex · horários variados" quando não; só os dias quando atende o dia todo.
 */
export function formatAvailability(
  days: number[] | null | undefined,
  periods: AvailablePeriods | null | undefined,
): string {
  const base = formatAvailableDays(days);
  if (!base || !periods || Object.keys(periods).length === 0) return base;
  const sorted = [...new Set(days!)].sort((a, b) => a - b);
  const keys = sorted.map((d) => (periods[String(d)] ?? []).join(','));
  if (keys.every((k) => k === keys[0])) {
    return keys[0] ? `${base} · ${formatPeriods(periods[String(sorted[0])]!)}` : base;
  }
  return `${base} · horários variados`;
}

/** Tempo de resposta legível: "menos de 1 h", "2 h", "1 dia", "3 dias". */
export function formatHours(hours: number): string {
  if (hours < 1) return 'menos de 1 h';
  if (hours < 24) return `${Math.round(hours)} h`;
  const days = Math.round(hours / 24);
  return days === 1 ? '1 dia' : `${days} dias`;
}

/** Tamanho de arquivo legível: "512 B", "850 KB", "1,2 MB", "12 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toLocaleString('pt-BR', { maximumFractionDigits: mb < 10 ? 1 : 0 })} MB`;
}

// Só a hora:minuto de um ISO (ex.: "14:30"), no fuso do navegador.
export const hm = (iso: string): string =>
  new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

export const BARTER_STATUS_LABEL: Record<string, string> = {
  proposed: 'Proposta',
  accepted: 'Aceita',
  rejected: 'Recusada',
  active: 'Em andamento',
  completed: 'Concluída',
  cancelled: 'Cancelada',
  disputed: 'Em disputa',
};

export const STATUS_LABEL: Record<string, string> = {
  pending: 'Pendente',
  accepted: 'Aceito',
  rejected: 'Recusado',
  in_progress: 'Em andamento',
  delivered: 'Entregue',
  revision_requested: 'Revisão',
  completed: 'Concluído',
  cancelled: 'Cancelado',
  disputed: 'Disputa',
};

// Rótulo do status da contratação; pendente com contraproposta (seq > 1) é "Em negociação".
export const statusLabel = (c: Pick<Contract, 'status' | 'negotiation'>): string =>
  c.status === 'pending' && (c.negotiation?.seq ?? 0) > 1
    ? 'Em negociação'
    : (STATUS_LABEL[c.status] ?? c.status);

export const MILESTONE_STATUS_LABEL: Record<string, string> = {
  pending: 'Aguardando aceite',
  funded: 'Em escrow',
  delivered: 'Entregue',
  approved: 'Aprovado',
  released: 'Liberado',
  cancelled: 'Cancelado',
};

export const DISPUTE_REASON_LABEL: Record<string, string> = {
  not_delivered: 'Não foi entregue',
  quality: 'Qualidade abaixo do combinado',
  deadline: 'Prazo não cumprido',
  scope: 'Escopo diferente do combinado',
  payment: 'Problema com pagamento',
  other: 'Outro motivo',
};

export const DISPUTE_STATUS_LABEL: Record<string, string> = {
  open: 'Aberta',
  under_review: 'Em análise',
  awaiting_parties: 'Aguardando as partes',
  resolved: 'Resolvida',
  closed: 'Encerrada',
};

export const RESOLUTION_LABEL: Record<string, string> = {
  release_freelancer: 'Valor liberado ao freelancer',
  refund_client: 'Valor devolvido ao cliente',
  partial_split: 'Divisão do valor',
  none: 'Sem movimentação',
};

/** Linhas do extrato de R$ (wallet_transactions.reason). */
export const WALLET_REASON_LABEL: Record<string, string> = {
  deposit: 'Depósito na carteira',
  hold: 'Reservado para a proposta',
  hold_release: 'Reserva devolvida na negociação',
  payment: 'Pagamento da contratação',
  escrow_in: 'Recebido em escrow',
  escrow_release: 'Liberado do escrow',
  escrow_refund: 'Escrow devolvido ao cliente',
  refund: 'Reembolso',
  withdrawal: 'Saque solicitado',
  withdrawal_refund: 'Saque estornado',
  barter_hold: 'Torna reservada para a troca',
  barter_payment: 'Torna paga na troca',
  barter_in: 'Torna recebida na troca',
};

export const TORNA_STATUS_LABEL: Record<string, string> = {
  none: '',
  pending: 'torna reservada no aceite',
  held: 'torna reservada',
  paid: 'torna paga',
  refunded: 'torna devolvida',
};

export const WITHDRAWAL_STATUS_LABEL: Record<string, string> = {
  requested: 'Aguardando',
  processing: 'Em processamento',
  completed: 'Concluído',
  failed: 'Falhou',
  cancelled: 'Cancelado',
};

/** Classe visual (pill) de cada status de saque. */
export const WITHDRAWAL_STATUS_TONE: Record<string, string> = {
  requested: 'pending',
  processing: 'in_progress',
  completed: 'completed',
  failed: 'cancelled',
  cancelled: 'cancelled',
};

export const DEPOSIT_STATUS_LABEL: Record<string, string> = {
  pending: 'Aguardando pagamento',
  processing: 'Processando',
  paid: 'Confirmado',
  failed: 'Falhou',
  refunded: 'Estornado',
  cancelled: 'Vencido',
};

const DEPOSIT_METHOD_LABEL: Record<DepositMethod, string> = {
  pix: 'PIX',
  credit_card: 'Cartão de crédito',
  debit_card: 'Cartão de débito',
  boleto: 'Boleto',
  wallet: 'Saldo Mercado Pago',
};

/** Quanto falta para vencer, na unidade que se lê: minutos, horas ou dias. */
export function timeLeftLabel(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} dias`;
}

/** Como o depósito foi (ou vai ser) pago: no Mercado Pago, a forma só existe depois de pagar. */
export function depositMethodLabel(d: Pick<Deposit, 'method' | 'gateway'>): string {
  if (d.method) return DEPOSIT_METHOD_LABEL[d.method] ?? d.method;
  return d.gateway === 'mercadopago' ? 'Mercado Pago' : 'PIX';
}

export const EXPORT_STATUS_LABEL: Record<string, string> = {
  pending: 'gerando',
  processing: 'gerando',
  ready: 'pronta',
  downloaded: 'baixada',
  expired: 'expirada',
  failed: 'falhou',
};

export const DELETION_STATUS_LABEL: Record<string, string> = {
  pending: 'em análise',
  processing: 'em processamento',
  completed: 'concluída',
  rejected: 'recusada',
};

export const REPORT_REASON_LABEL: Record<string, string> = {
  spam: 'Spam',
  fraud: 'Fraude ou golpe',
  offensive: 'Conteúdo ofensivo',
  off_platform: 'Tenta negociar fora da plataforma',
  illegal: 'Atividade ilegal',
  other: 'Outro',
};

/** Situação de uma imagem removida, como o dono vê no perfil (ADR 41). */
export const REMOVAL_STATUS_LABEL: Record<string, string> = {
  removed: 'Removida',
  appealed: 'Contestação em análise',
  upheld: 'Remoção mantida',
  overturned: 'Remoção revertida',
};

/** Situação de uma contestação na fila do admin (ADR 41). */
export const APPEAL_STATUS_LABEL: Record<string, string> = {
  appealed: 'Aguardando decisão',
  upheld: 'Mantida',
  overturned: 'Revertida',
};

/** Situação de um grupo de denúncias na fila de moderação (ADR 39). */
export const REPORT_STATUS_LABEL: Record<string, string> = {
  pending: 'Pendente',
  reviewing: 'Em análise',
  actioned: 'Com ação',
  dismissed: 'Dispensada',
};
