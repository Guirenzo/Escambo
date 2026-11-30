/**
 * Hooks de dados do web: a ponte entre as telas e a API, feita com o TanStack Query (ADR 13).
 * Camada: estado de servidor do front. A tela chama um hook; o hook chama `api.x()` (lib/api.ts).
 * Como o TanStack Query funciona, em poucas palavras:
 *   - useQuery({ queryKey, queryFn }): busca e guarda no cache com aquela chave. A tela recebe
 *     data, isLoading e error; quem usa a mesma chave divide a mesma resposta.
 *   - useMutation({ mutationFn, onSuccess }): uma ação que muda algo no servidor (POST, PUT,
 *     DELETE). Depois, invalida as chaves afetadas: o cache marca o dado como velho, busca de
 *     novo e a tela se redesenha com o valor do servidor. É assim que a tela atualiza.
 *   - useInfiniteQuery: lista paginada ("Carregar mais"), que junta as páginas.
 * O cache (QueryClient) nasce em lib/query.ts e chega a todos pelo main.tsx.
 */
// Índice do arquivo:
//   - qk: as chaves do cache num lugar só (quem grava e quem lê usam a mesma);
//   - Queries: suporte, carteira, ranking, missões, serviços, contratações, extratos e
//     notificações (useNotifications);
//   - Mutations: ações da contratação (aceite, oferta, cancelamento, prazo, entrega, marcos),
//     serviços, chat, carteira, notificações, trocas e perfis;
//   - Fase B: créditos, impulsionamento e useCreateContract; avaliações; perfil público;
//   - Favoritos: useFavorites e useToggleFavorite;
//   - disputas, denúncias, LGPD, portfólio e admin; buscas salvas; 2FA e atendimento.
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  SupportTicketQuery,
  CreateSupportTicketRequest,
  ReplySupportTicketRequest,
  AdminReplySupportTicketRequest,
  UpdateSupportTicketRequest,
  CreateBarterRequest, 
  CreateBoostRequest,
  CreateContentReportRequest,
  CreateContractRequest,
  CounterOfferRequest,
  ContractStatus,
  AdminReportAction,
  AppealDecision,
  CreateDepositRequest,
  CreateReviewRequest,
  CreateSavedSearchRequest,
  CreateServiceRequest,
  FavoriteTargetType,
  FinanceGranularity,
  OpenDisputeRequest,
  PortfolioItem,
  ResolveDisputeRequest,
  UpdateSavedSearchRequest,
  UpdateServiceRequest,
  UpsertClientProfileRequest,
  UpsertCompanyProfileRequest,
  VerifyCpfRequest,
  UpsertFreelancerProfileRequest,
  UpsertPortfolioItemRequest,
  CreateWithdrawalRequest,
  WalletEarningsQuery,
  LeaderboardQuery,
} from '@escambo/types';
import { api, type ServiceQuery } from './api';
import { orderByIds } from './reorder';

/** Chaves de cache — centralizadas para invalidação consistente. */
// Uma chave é uma lista, ex.: ['contract', 12]. Invalidar ['contract'] alcança todas as que
// começam assim (o detalhe de toda contratação no cache); qk.contract(12), só aquela.
export const qk = {
  support: (admin: boolean) => ['support', admin ? 'admin' : 'own'] as const,
  supportTickets: (admin: boolean, query: SupportTicketQuery) =>
    ['support', admin ? 'admin' : 'own', 'list', query] as const,
  supportTicket: (admin: boolean, id: number | null) =>
    ['support', admin ? 'admin' : 'own', 'ticket', id] as const,
  wallet: ['wallet'] as const,
  gamification: ['gamification'] as const,
  leaderboard: ['leaderboard'] as const,
  missions: ['missions'] as const,
  categories: ['categories'] as const,
  services: (p?: ServiceQuery) => ['services', p ?? {}] as const,
  creditTransactions: ['creditTransactions'] as const,
  boostPlans: ['boostPlans'] as const,
  myBoosts: ['myBoosts'] as const,
  contracts: ['contracts'] as const,
  contract: (id: number) => ['contract', id] as const,
  chat: (id: number) => ['chat', id] as const,
  withdrawals: ['withdrawals'] as const,
  walletTransactions: ['walletTransactions'] as const,
  deposits: ['deposits'] as const,
  deposit: (id: number) => ['deposit', id] as const,
  adminWithdrawals: (status: string) => ['adminWithdrawals', status] as const,
  adminDeletions: (status: string) => ['adminDeletions', status] as const,
  adminEmails: ['adminEmails'] as const,
  adminReports: (status: string) => ['adminReports', status] as const,
  adminAppeals: (status: string) => ['adminAppeals', status] as const,
  myModeration: ['myModeration'] as const,
  myDropouts: ['myDropouts'] as const,
  adminDropouts: ['adminDropouts'] as const,
  adminUserDropouts: (ulid: string) => ['adminUserDropouts', ulid] as const,
  notifications: ['notifications'] as const,
  barters: ['barters'] as const,
  profiles: ['profiles'] as const,
  favorites: ['favorites'] as const,
  savedSearches: ['savedSearches'] as const,
  disputes: ['disputes'] as const,
  adminMetrics: ['adminMetrics'] as const,
  adminStorage: ['adminStorage'] as const,
  moderationHealth: (days: number) => ['moderationHealth', days] as const,
  adminSettings: ['adminSettings'] as const,
  publicSettings: ['publicSettings'] as const,
  adminDisputes: ['adminDisputes'] as const,
  exportRequests: ['exportRequests'] as const,
  consents: ['consents'] as const,
  deletionRequests: ['deletionRequests'] as const,
  reviews: (freelancerId: number) => ['reviews', freelancerId] as const,
  publicFreelancer: (ulid: string) => ['publicFreelancer', ulid] as const,
  publicCompany: (ulid: string) => ['publicCompany', ulid] as const,
  cpf: ['cpf'] as const,
  mfaStatus: ['mfaStatus'] as const,
  adminAccountLookup: (email: string) => ['adminAccountLookup', email] as const,
};

// ---------- Queries ----------
/** Só consulta periodicamente com a aba visível; TanStack também atualiza ao recuperar o foco. */
export const useSupportTickets = (query: SupportTicketQuery, admin = false) =>
  useQuery({
    queryKey: qk.supportTickets(admin, query),
    queryFn: () => (admin ? api.adminSupportTickets(query) : api.supportTickets(query)),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

/** A primeira janela é a conversa recente; as anteriores são carregadas sem perder as novas. */
export const useSupportTicket = (id: number | null, admin = false) =>
  useInfiniteQuery({
    queryKey: qk.supportTicket(admin, id),
    queryFn: ({ pageParam }) =>
      admin ? api.adminSupportTicket(id!, pageParam) : api.supportTicket(id!, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBeforeId ?? undefined,
    enabled: id != null,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

// Ações do suporte: abrir, responder, fechar e (só admin) mudar o chamado. Cada uma chama a
// API e, no sucesso, recarrega os chamados e as notificações.
export function useSupportActions(admin = false) {
  const qc = useQueryClient();
  // Invalida os chamados (da pessoa ou do admin) e as notificações: as telas buscam de novo.
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: qk.support(admin) });
    void qc.invalidateQueries({ queryKey: qk.notifications });
  };
  return {
    // POST /api/support/tickets: abre um chamado.
    create: useMutation({
      mutationFn: (body: CreateSupportTicketRequest) => api.createSupportTicket(body),
      onSuccess: refresh,
    }),
    // Responde o chamado: o admin em /api/admin/support/tickets/:id/messages; a pessoa em
    // /api/support/tickets/:id/messages, só com o texto.
    reply: useMutation({
      mutationFn: ({
        id,
        body,
      }: {
        id: number;
        body: ReplySupportTicketRequest | AdminReplySupportTicketRequest;
      }) =>
        admin
          ? api.adminReplySupportTicket(id, body)
          : api.replySupportTicket(id, { message: body.message }),
      onSuccess: refresh,
    }),
    // POST /api/support/tickets/:id/close: fecha o chamado.
    close: useMutation({
      mutationFn: (id: number) => api.closeSupportTicket(id),
      onSuccess: refresh,
    }),
    // PATCH /api/admin/support/tickets/:id: o admin muda a prioridade ou o status.
    update: useMutation({
      mutationFn: ({ id, body }: { id: number; body: UpdateSupportTicketRequest }) =>
        api.adminUpdateSupportTicket(id, body),
      onSuccess: refresh,
    }),
  };
}

// GET /api/wallet: os saldos da carteira, no cache qk.wallet.
export const useWallet = () => useQuery({ queryKey: qk.wallet, queryFn: () => api.wallet() });
// GET /api/gamification/me: XP, nível, ranking e selos da conta (cache qk.gamification).
export const useGamification = () =>
  useQuery({ queryKey: qk.gamification, queryFn: () => api.gamification() });
/** Ranking (RF-067): sem filtro, o geral por XP; com categoria e/ou o "perto de mim", a RN-056. */
export const useLeaderboard = (filter?: LeaderboardQuery) =>
  useQuery({
    queryKey: filter ? [...qk.leaderboard, filter] : qk.leaderboard,
    queryFn: () => (filter ? api.leaderboard(filter) : api.leaderboard()),
  });
/** Missões do período vigente (RF-066); abrir o cartão conta como o acesso do dia. */
/** Missão cumprida há menos disto foi cumprida pela própria leitura (a presença do dia). */
const JUST_COMPLETED_MS = 60_000;

// GET /api/gamification/me/missions: as missões do período. Se a própria leitura acabou de
// cumprir uma missão, recarrega o XP e o ranking.
export const useMissions = () => {
  const qc = useQueryClient();
  return useQuery({
    queryKey: qk.missions,
    queryFn: async () => {
      const missions = await api.missions();
      // A presença do dia se cumpre nesta leitura e não gera aviso (ADR 63): sem isto, o XP e o
      // ranking da tela ficariam com o valor de antes até alguém relê-los.
      const now = Date.now();
      const fresh = missions.some(
        (m) => m.completedAt !== null && now - Date.parse(m.completedAt) < JUST_COMPLETED_MS,
      );
      if (fresh) {
        void qc.invalidateQueries({ queryKey: qk.gamification });
        void qc.invalidateQueries({ queryKey: qk.leaderboard });
      }
      return missions;
    },
  });
};
// GET /api/categories: as categorias de serviço; o cache vale por 5 min sem buscar de novo.
export const useCategories = () =>
  useQuery({ queryKey: qk.categories, queryFn: () => api.categories(), staleTime: 5 * 60_000 });
// GET /api/services com os filtros: a busca de serviços, sem o "Carregar mais".
export const useServices = (p?: ServiceQuery) =>
  useQuery({ queryKey: qk.services(p), queryFn: () => api.listServices(p) });
/** Tamanho da página da busca de serviços ("Carregar mais" traz a próxima). */
export const SERVICES_PAGE = 12;

/** Busca de serviços paginada: acumula páginas e sabe se há mais. */
export const useServicesInfinite = (p?: Omit<ServiceQuery, 'page' | 'limit'>) =>
  useInfiniteQuery({
    queryKey: ['services', 'infinite', p ?? {}] as const,
    queryFn: ({ pageParam }) =>
      api.listServices({ ...(p ?? {}), page: pageParam, limit: SERVICES_PAGE }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.items.length === SERVICES_PAGE ? last.page + 1 : undefined),
  });

export const CONTRACTS_PAGE = 20;

/**
 * Lista de contratações do painel (RF-040): acumula páginas ("carregar mais") e sabe pelo total da
 * API se há mais. A chave fica sob `qk.contracts`: toda ação que invalida a lista alcança o filtro.
 */
export const useContractList = (status: ContractStatus[] = []) =>
  useInfiniteQuery({
    queryKey: [...qk.contracts, 'list', status] as const,
    queryFn: ({ pageParam }) =>
      api.contracts({
        page: pageParam,
        limit: CONTRACTS_PAGE,
        ...(status.length > 0 ? { status } : {}),
      }),
    initialPageParam: 1,
    getNextPageParam: (last, pages) =>
      last.items.length > 0 && pages.reduce((n, p) => n + p.items.length, 0) < last.total
        ? last.page + 1
        : undefined,
  });
// GET /api/contracts/:id: a contratação com o histórico (a Sala do contrato).
export const useContractDetail = (id: number) =>
  useQuery({ queryKey: qk.contract(id), queryFn: () => api.contractDetail(id) });
// GET /api/messaging/contracts/:id: as mensagens do chat do contrato.
export const useChatHistory = (id: number) =>
  useQuery({ queryKey: qk.chat(id), queryFn: () => api.chatHistory(id) });
// GET /api/withdrawals: os saques da conta.
export const useWithdrawals = () =>
  useQuery({ queryKey: qk.withdrawals, queryFn: () => api.withdrawals() });
/** Tamanho da página dos extratos de R$ e de créditos ("Carregar mais" traz a próxima). */
export const WALLET_TX_PAGE = 20;

/** Período dos extratos (RF-047): dias "AAAA-MM-DD", no fuso da conta; vazio = tudo. */
export interface WalletPeriod {
  from?: string;
  to?: string;
}

/**
 * Extrato paginado e filtrado por período (R$ ou créditos): acumula as páginas e sabe se há mais
 * pelo `hasMore` da API. Período invertido não vai à API (a tela avisa). A chave começa pela do
 * extrato: o que invalida o extrato invalida todos os períodos e páginas.
 */
function usePeriodLedger<Page extends { page: number; hasMore: boolean }>(
  key: readonly string[],
  period: WalletPeriod,
  fetchPage: (query: WalletPeriod & { page: number; limit: number }) => Promise<Page>,
) {
  const p = { from: period.from || undefined, to: period.to || undefined };
  return useInfiniteQuery({
    queryKey: [...key, p] as const,
    queryFn: ({ pageParam }) => fetchPage({ ...p, page: pageParam, limit: WALLET_TX_PAGE }),
    initialPageParam: 1,
    getNextPageParam: (last: Page) => (last.hasMore ? last.page + 1 : undefined),
    enabled: !(p.from && p.to && p.from > p.to),
  });
}

/** Extrato de R$ por período (RF-047). */
export const useWalletTransactions = (period: WalletPeriod = {}) =>
  usePeriodLedger(qk.walletTransactions, period, (query) => api.walletTransactions(query));
/**
 * Ganhos por período (RF-082). A chave começa pela do extrato de R$: o que invalida o extrato (uma
 * contratação concluída, uma troca liquidada) invalida os ganhos também.
 */
export const useWalletEarnings = (query: WalletEarningsQuery) =>
  useQuery({
    queryKey: [...qk.walletTransactions, 'earnings', query] as const,
    queryFn: () => api.walletEarnings(query),
    // Trocar o período mantém o gráfico anterior (apagado) até o novo chegar: sem pulo de layout.
    placeholderData: keepPreviousData,
  });
// GET /api/wallet/deposits: os depósitos da conta.
export const useDeposits = () => useQuery({ queryKey: qk.deposits, queryFn: () => api.deposits() });
/** Situação de uma cobrança; enquanto pendente, consulta a cada 3 s (o webhook pode chegar a qualquer momento). */
export const useDeposit = (id: number | null, poll: boolean) =>
  useQuery({
    queryKey: qk.deposit(id ?? 0),
    queryFn: () => api.deposit(id!),
    enabled: id != null,
    refetchInterval: poll ? 3000 : false,
  });
/**
 * Notificações da conta: o sino do topo (o Shell lê o `unreadCount`) e a tela Notificações.
 * Busca de novo a cada 30 s como rede de segurança; o aviso na hora chega pelo socket
 * (lib/realtime.ts), que invalida esta mesma chave (ADR 8).
 */
export const useNotifications = () =>
  useQuery({
    queryKey: qk.notifications,
    queryFn: () => api.notifications(),
    refetchInterval: 30_000,
  });
// GET /api/barters: as trocas (escambo) da conta.
export const useBarters = () => useQuery({ queryKey: qk.barters, queryFn: () => api.barters() });
// GET /api/profiles/me: os perfis da conta (freelancer, cliente e empresa).
export const useProfilesMe = () =>
  useQuery({ queryKey: qk.profiles, queryFn: () => api.profilesMe() });

// ---------- Mutations (invalidam o que mudou) ----------
// O padrão das mutations: chamam a API e, no onSuccess (ou no onSettled, que roda também no
// erro, porque um 409 quer dizer que a tela está velha), invalidam as chaves do que mudou.
type ContractAction = 'accept' | 'reject' | 'approve';

// POST /api/contracts/:id/accept, /reject ou /approve. Também no erro, recarrega a lista, a
// Sala, a carteira, o XP e os extratos de R$ e de créditos.
export function useContractAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action, seq }: { id: number; action: ContractAction; seq?: number }) =>
      seq === undefined ? api.contractAction(id, action) : api.contractAction(id, action, seq),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
      void qc.invalidateQueries({ queryKey: qk.wallet });
      void qc.invalidateQueries({ queryKey: qk.gamification });
      void qc.invalidateQueries({ queryKey: qk.walletTransactions });
      void qc.invalidateQueries({ queryKey: qk.creditTransactions });
    },
  });
}

/** Toda decisão usa a oferta vista; erros também recarregam a Sala e a reserva. */
export function useCounterOffer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: CounterOfferRequest & { id: number }) =>
      api.counterOffer(id, body),
    onSettled: (_d, _e, { id }) => {
      for (const queryKey of [qk.contracts, qk.contract(id), qk.wallet, qk.walletTransactions])
        void qc.invalidateQueries({ queryKey });
    },
  });
}

// POST /api/contracts/:id/offers/:seq/accept: aceita a contraproposta. Também no erro,
// recarrega a lista, a Sala, a carteira e os extratos.
export function useAcceptCounterOffer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, seq }: { id: number; seq: number }) => api.acceptCounterOffer(id, seq),
    onSettled: (_d, _e, { id }) => {
      for (const queryKey of [
        qk.contracts,
        qk.contract(id),
        qk.wallet,
        qk.walletTransactions,
        qk.creditTransactions,
      ])
        void qc.invalidateQueries({ queryKey });
    },
  });
}

/**
 * Cancelar (cliente) ou desistir (freelancer) com o valor que o modal mostrou (ADR 57). Devolve
 * o que foi liquidado, para o aviso; 409 cancel_quote_changed recarrega a contratação.
 */
export function useCancelContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      expectedRefund,
      expectedDropoutCount,
      seq,
    }: {
      id: number;
      expectedRefund?: number;
      expectedDropoutCount?: number;
      seq?: number;
    }) =>
      api.cancelContract(id, {
        ...(expectedRefund === undefined ? {} : { expectedRefund }),
        ...(expectedDropoutCount === undefined ? {} : { expectedDropoutCount }),
        ...(seq === undefined ? {} : { seq }),
      }),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
      void qc.invalidateQueries({ queryKey: qk.wallet });
      void qc.invalidateQueries({ queryKey: qk.myDropouts });
      void qc.invalidateQueries({ queryKey: ['publicFreelancer'] });
    },
  });
}

// GET /api/profiles/me/dropouts: as desistências da própria conta.
export const useMyDropouts = () =>
  useQuery({ queryKey: qk.myDropouts, queryFn: () => api.myDropouts() });

// Recarrega tudo que uma desistência muda: as minhas, o perfil público, as contratações e as
// telas do admin (desistências, saúde da moderação e denúncias).
function invalidateDropouts(qc: ReturnType<typeof useQueryClient>): void {
  for (const key of [
    qk.myDropouts,
    ['publicFreelancer'],
    qk.contracts,
    ['contract'],
    qk.adminDropouts,
    ['adminUserDropouts'],
    ['moderationHealth'],
    ['adminReports'],
  ]) {
    void qc.invalidateQueries({ queryKey: key });
  }
}

// POST /api/contracts/:id/dropout/agreed: o cliente concorda com a desistência do freelancer.
export function useAgreeDropout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.agreeDropout(id),
    onSettled: () => invalidateDropouts(qc),
  });
}

// POST /api/profiles/me/dropouts/:id/appeal: contesta a desistência com um texto.
export function useAppealDropout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, text }: { id: number; text: string }) => api.appealDropout(id, text),
    onSettled: () => invalidateDropouts(qc),
  });
}

// GET /api/admin/dropouts?status=appealed: as desistências contestadas (fila do admin).
export const useAdminDropouts = () =>
  useQuery({ queryKey: qk.adminDropouts, queryFn: () => api.adminDropouts() });

// GET /api/admin/users/:ulid/dropouts: as desistências de um usuário; só busca com o ulid.
export const useAdminUserDropouts = (ulid: string) =>
  useQuery({
    queryKey: qk.adminUserDropouts(ulid),
    queryFn: () => api.adminUserDropouts(ulid),
    enabled: Boolean(ulid),
  });

// POST /api/admin/dropouts/:id/excuse ou /uphold: o admin abona ou mantém a desistência.
export function useAdminDropoutDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      decision,
      note,
    }: {
      id: number;
      decision: 'excuse' | 'uphold';
      note: string;
    }) => api.adminDecideDropout(id, decision, note),
    onSettled: () => invalidateDropouts(qc),
  });
}

/** Cliente pede ajustes numa entrega: volta para o freelancer com o motivo. */
export function useRequestRevision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, note }: { id: number; note: string }) => api.requestRevision(id, note),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
    },
  });
}

// POST /api/contracts/:id/revisions/grant: o freelancer libera mais uma revisão.
// Também no erro, recarrega a lista e a Sala.
export function useGrantContractRevision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: number }) => api.grantContractRevision(id),
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
    },
  });
}

// POST /api/contracts/:id/milestones/:milestoneId/revisions/grant: mais uma revisão no
// marco. Também no erro, recarrega a lista e a Sala.
export function useGrantMilestoneRevision(contractId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ milestoneId }: { milestoneId: number }) =>
      api.grantMilestoneRevision(contractId, milestoneId),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(contractId) });
    },
  });
}

/** Extensão de prazo (RN-028): pedido do freelancer e decisão do cliente atualizam a Sala e a lista. */
export function useRequestExtension() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, deadlineAt, reason }: { id: number; deadlineAt: string; reason: string }) =>
      api.requestExtension(id, { deadlineAt, reason }),
    // Também no erro (ADR 57): um 409 quer dizer que a Sala está velha e precisa recarregar.
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
    },
  });
}

// POST /api/contracts/:id/extension/accept ou /decline: o cliente decide o pedido de prazo.
export function useResolveExtension() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      decision,
      seq,
    }: {
      id: number;
      decision: 'accept' | 'decline';
      seq?: number;
    }) => api.resolveExtension(id, decision, seq),
    // Também no erro: com o pedido trocado ou expirado (409), a Sala recarrega o pedido atual.
    onSettled: (_d, _e, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
    },
  });
}

// POST /api/contracts/:id/deliver: o freelancer entrega (mensagem, arquivos e links).
// Recarrega a lista e a Sala; com arquivo, o chat também.
export function useDeliverContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      message,
      attachments,
      links,
    }: {
      id: number;
      message: string;
      /** Arquivos da entrega (RF-035): também aparecem no chat do par. */
      attachments?: File[];
      links?: string[];
    }) => api.deliverContract(id, message, attachments, links),
    onSuccess: (_d, { id, attachments }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(id) });
      if (attachments?.length) void qc.invalidateQueries({ queryKey: qk.chat(id) });
    },
  });
}

/** Ação num marco (RN-069): atualiza a sala, a lista e a carteira (liberação parcial). */
export function useMilestoneAction(contractId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      milestoneId,
      action,
      text,
      attachments,
    }: {
      milestoneId: number;
      action: 'deliver' | 'approve' | 'request-revision';
      text?: string;
      /** Arquivos da entrega do marco (RF-035). */
      attachments?: File[];
    }) => api.milestoneAction(contractId, milestoneId, action, text, attachments),
    onSuccess: (contract, { attachments }) => {
      qc.setQueryData(qk.contract(contractId), contract);
      if (attachments?.length) void qc.invalidateQueries({ queryKey: qk.chat(contractId) });
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.wallet });
      void qc.invalidateQueries({ queryKey: qk.walletTransactions });
      void qc.invalidateQueries({ queryKey: qk.gamification });
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(contractId) });
    },
  });
}

// POST /api/services: publica o serviço e recarrega tudo sob ['services'].
export function useCreateService() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateServiceRequest) => api.createService(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['services'] }),
  });
}

/** Detalhe do serviço (debaixo de ['services']: editar e pausar já o recarregam). */
export const useService = (id: number) =>
  useQuery({
    queryKey: ['services', 'detail', id] as const,
    queryFn: () => api.service(id),
    enabled: Number.isInteger(id) && id > 0,
  });

/** "Meus serviços" (RF-030): debaixo de ['services'], então criar, editar e pausar já a recarregam. */
export const useMyServices = () =>
  useQuery({ queryKey: ['services', 'mine'] as const, queryFn: () => api.myServices() });

/** Edita, pausa ou reativa um serviço; recarrega a busca, o perfil público e "meus serviços". */
export function useUpdateService() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: UpdateServiceRequest }) =>
      api.updateService(id, body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['services'] }),
  });
}

// POST /api/messaging/contracts/:id: envia a mensagem e recarrega o chat.
export function useSendMessage(contractId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (content: string) => api.sendMessage(contractId, content),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.chat(contractId) }),
  });
}

/**
 * Leitura (RF-059): marca como lidas as recebidas até a mensagem dada. Não recarrega o histórico:
 * quem mandou fica sabendo pelo evento `message:read`, e a própria Sala também o recebe.
 */
export function useMarkChatRead(contractId: number) {
  return useMutation({ mutationFn: (upTo: number) => api.markChatRead(contractId, upTo) });
}

/** Imagem ou arquivo no chat, com legenda opcional. */
export function useSendAttachment(contractId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, content }: { file: File; content?: string }) =>
      api.sendAttachment(contractId, file, content),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.chat(contractId) }),
  });
}

/** Bytes de um anexo do chat (exige o token). Fica em cache enquanto a Sala está aberta. */
export const useAttachmentBlob = (url: string, name: string, enabled = true) =>
  useQuery({
    queryKey: ['attachment', url] as const,
    queryFn: () => api.attachmentBlob(url, name),
    enabled,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
  });

/** Tudo que muda quando dinheiro entra ou sai da carteira. */
const WALLET_KEYS = [qk.wallet, qk.walletTransactions, qk.deposits, qk.withdrawals] as const;
// Recarrega o saldo, o extrato de R$, os depósitos e os saques (as chaves de WALLET_KEYS).
function invalidateWallet(qc: ReturnType<typeof useQueryClient>): void {
  for (const key of WALLET_KEYS) void qc.invalidateQueries({ queryKey: key });
}

// POST /api/wallet/deposits: cria a cobrança do depósito e recarrega a lista de depósitos.
export function useCreateDeposit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateDepositRequest) => api.createDeposit(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.deposits }),
  });
}

// POST /api/wallet/deposits/:id/simulate (demonstração): grava no cache o depósito que voltou
// e recarrega a carteira e as notificações.
export function useSimulateDeposit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.simulateDeposit(id),
    onSuccess: (d) => {
      qc.setQueryData(qk.deposit(d.id), d);
      invalidateWallet(qc);
      void qc.invalidateQueries({ queryKey: qk.notifications });
    },
  });
}

// POST /api/withdrawals/:id/cancel: cancela o saque e recarrega a carteira.
export function useCancelWithdrawal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.cancelWithdrawal(id),
    onSuccess: () => invalidateWallet(qc),
  });
}

// POST /api/withdrawals: pede o saque e recarrega a carteira.
export function useRequestWithdrawal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateWithdrawalRequest) => api.requestWithdrawal(body),
    onSuccess: () => invalidateWallet(qc),
  });
}

// POST /api/notifications/:id/read: marca a notificação como lida e recarrega a lista.
export function useMarkNotificationRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.markNotificationRead(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.notifications }),
  });
}

// POST /api/notifications/read-all: marca todas como lidas e recarrega a lista.
export function useMarkAllNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.markAllNotificationsRead(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.notifications }),
  });
}

// POST /api/barters: propõe a troca; recarrega as trocas e os chats.
export function useProposeBarter() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateBarterRequest) => api.proposeBarter(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.barters });
      // Uma troca proposta reabre a conversa do par (RF-062).
      void qc.invalidateQueries({ queryKey: ['chat'] });
    },
  });
}

// POST /api/barters/:id/accept, /reject ou /cancel; recarrega trocas, contratações e chats.
export function useBarterAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: number; action: 'accept' | 'reject' | 'cancel' }) =>
      api.barterAction(id, action),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.barters });
      void qc.invalidateQueries({ queryKey: qk.contracts });
      // Aceitar, recusar ou cancelar abre ou fecha a conversa do par (RF-062).
      void qc.invalidateQueries({ queryKey: ['chat'] });
    },
  });
}

// PUT /api/profiles/freelancer: salva o perfil de freelancer e recarrega os perfis.
export function usePutFreelancerProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpsertFreelancerProfileRequest) => api.putFreelancerProfile(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.profiles }),
  });
}

// PUT /api/profiles/client: salva o perfil de cliente e recarrega os perfis.
export function usePutClientProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpsertClientProfileRequest) => api.putClientProfile(body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.profiles }),
  });
}

/** Dados da empresa (RF-018): o perfil e a página pública mudam juntos. */
export function usePutCompanyProfile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpsertCompanyProfileRequest) => api.putCompanyProfile(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.profiles });
      void qc.invalidateQueries({ queryKey: ['publicCompany'] });
    },
  });
}

// GET /api/profiles/company/:ulid: a página pública da empresa; só busca com o ulid.
export const usePublicCompany = (ulid: string | undefined) =>
  useQuery({
    queryKey: qk.publicCompany(ulid ?? ''),
    queryFn: () => api.publicCompany(ulid!),
    enabled: !!ulid,
  });

/** CPF do freelancer (RF-020): o Perfil e a Carteira leem daqui. */
export const useCpfStatus = (enabled = true) =>
  useQuery({ queryKey: qk.cpf, queryFn: () => api.cpfStatus(), enabled });

// PUT /api/profiles/me/cpf: valida o CPF e grava a situação que voltou direto no cache.
export function useVerifyCpf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: VerifyCpfRequest) => api.verifyCpf(body),
    onSuccess: (status) => qc.setQueryData(qk.cpf, status),
  });
}

// ---------- Fase B: diferenciais ----------
/** Extrato de créditos por período e com "Carregar mais", como o de R$ (RF-047). */
export const useCreditTransactions = (period: WalletPeriod = {}) =>
  usePeriodLedger(qk.creditTransactions, period, (query) => api.creditTransactions(query));
// GET /api/boosts/plans: os planos de impulsionamento; o cache vale por 5 min.
export const useBoostPlans = () =>
  useQuery({ queryKey: qk.boostPlans, queryFn: () => api.boostPlans(), staleTime: 5 * 60_000 });
// GET /api/boosts: os impulsionamentos da conta.
export const useMyBoosts = () => useQuery({ queryKey: qk.myBoosts, queryFn: () => api.myBoosts() });

/** Cliente contrata um serviço (dinheiro ou créditos Escambo). */
// Quem usa: o ContratarModal, com `create.mutateAsync(body)` (chama api.createContract).
// No sucesso invalida as contratações, a carteira e os chats: as telas abertas buscam de novo.
export function useCreateContract() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateContractRequest) => api.createContract(body),
    onSuccess: () => {
      // A lista do painel passa a mostrar a proposta nova.
      void qc.invalidateQueries({ queryKey: qk.contracts });
      // Em dinheiro o valor fica reservado: o saldo livre da carteira mudou.
      void qc.invalidateQueries({ queryKey: qk.wallet });
      // A proposta nova reabre a conversa do par (RF-062), aberta em outra Sala.
      void qc.invalidateQueries({ queryKey: ['chat'] });
    },
  });
}

/** Freelancer impulsiona um serviço seu (paga em créditos). */
export function useCreateBoost() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateBoostRequest) => api.createBoost(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['services'] });
      void qc.invalidateQueries({ queryKey: qk.myBoosts });
      void qc.invalidateQueries({ queryKey: qk.wallet });
      void qc.invalidateQueries({ queryKey: qk.creditTransactions });
    },
  });
}

// ---------- Avaliações ----------
// GET /api/reviews?freelancerId=: as avaliações do freelancer; só busca com o id.
export const useFreelancerReviews = (freelancerId: number | undefined) =>
  useQuery({
    queryKey: qk.reviews(freelancerId ?? 0),
    queryFn: () => api.reviews(freelancerId!),
    enabled: !!freelancerId,
  });

/** Cliente avalia uma contratação concluída: atualiza contrato, perfil (nota) e score. */
export function useCreateReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateReviewRequest) => api.createReview(body),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.contract(r.contractId) });
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.reviews(r.revieweeId) });
      void qc.invalidateQueries({ queryKey: qk.profiles });
      void qc.invalidateQueries({ queryKey: qk.gamification });
      void qc.invalidateQueries({ queryKey: qk.leaderboard });
      void qc.invalidateQueries({ queryKey: ['services'] });
    },
  });
}

/** Freelancer responde (uma vez) a uma avaliação recebida. */
export function useRespondReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, response }: { id: number; response: string }) =>
      api.respondReview(id, response),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reviews'] });
      void qc.invalidateQueries({ queryKey: ['contract'] });
    },
  });
}

// ---------- Perfil público ----------
// GET /api/profiles/freelancer/:ulid: o perfil público do freelancer; só busca com o ulid.
export const usePublicFreelancer = (ulid: string | undefined) =>
  useQuery({
    queryKey: qk.publicFreelancer(ulid ?? ''),
    queryFn: () => api.publicFreelancer(ulid!),
    enabled: !!ulid,
  });

// ---------- Favoritos ----------
/**
 * Favoritos da conta (GET /favorites). As telas (Serviços, Serviço e Freelancer) montam com
 * isso o que já é favorito e passam `favorited` ao ServiceCard: é o que pinta o coração.
 */
export const useFavorites = () =>
  useQuery({ queryKey: qk.favorites, queryFn: () => api.favorites() });

/** Liga/desliga favorito de um serviço ou freelancer. */
// Recebe o alvo e se ele já é favorito: já é, chama removeFavorite (DELETE); não é, chama
// addFavorite (POST). No sucesso invalida qk.favorites: a lista volta do servidor e o coração
// muda. Este hook não trata o erro (não tem onError).
export function useToggleFavorite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      targetType,
      targetId,
      favorited,
    }: {
      targetType: FavoriteTargetType;
      targetId: number;
      favorited: boolean;
    }) =>
      favorited
        ? api.removeFavorite(targetType, targetId)
        : api.addFavorite({ targetType, targetId }),
    // Sem atualização otimista: o coração muda quando a lista nova chega do servidor.
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.favorites }),
  });
}

// ---------- Disputas, denúncias, LGPD e admin ----------
// GET /api/disputes: as disputas da conta.
export const useMyDisputes = () =>
  useQuery({ queryKey: qk.disputes, queryFn: () => api.disputes() });

// POST /api/disputes: abre a disputa; recarrega as disputas e, também no erro, a contratação.
export function useOpenDispute() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: OpenDisputeRequest) => api.openDispute(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.disputes });
    },
    onSettled: (_d, _e, { contractId }) => {
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: qk.contract(contractId) });
    },
  });
}

// POST /api/reports: envia a denúncia (não recarrega nada).
export function useCreateReport() {
  return useMutation({ mutationFn: (body: CreateContentReportRequest) => api.createReport(body) });
}

/** Uma consulta por carga do app: o Shell e o Perfil dividem, e quem grava invalida. */
export const useConsents = () =>
  useQuery({ queryKey: qk.consents, queryFn: () => api.consents(), staleTime: Infinity });
// GET /api/lgpd/export-requests: os pedidos de cópia dos dados.
export const useExportRequests = () =>
  useQuery({ queryKey: qk.exportRequests, queryFn: () => api.exportRequests() });
// GET /api/lgpd/deletion-requests: os pedidos de exclusão da conta.
export const useDeletionRequests = () =>
  useQuery({ queryKey: qk.deletionRequests, queryFn: () => api.deletionRequests() });

// POST /api/lgpd/export-requests: pede a cópia dos dados e recarrega a lista de pedidos.
export function useRequestExport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.requestExport(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.exportRequests }),
  });
}

// POST /api/lgpd/deletion-requests: pede a exclusão (motivo opcional) e recarrega os pedidos.
export function useRequestDeletion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (reason: string | null) => api.requestDeletion(reason),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.deletionRequests }),
  });
}

/** Portfólio do freelancer (meu): lista, adiciona e remove — o público vem no perfil por ulid. */
export const usePortfolio = () =>
  useQuery({ queryKey: ['portfolio'] as const, queryFn: () => api.myPortfolio() });

// Ações do portfólio: adicionar, remover e reordenar. Adicionar e remover recarregam a lista;
// reordenar muda a lista na hora (veja o comentário do reorder).
export function usePortfolioMutation() {
  const qc = useQueryClient();
  // Marca a lista ['portfolio'] como velha: ela é buscada de novo.
  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['portfolio'] });
  };
  return {
    // POST /api/profiles/portfolio: adiciona um trabalho.
    add: useMutation({
      mutationFn: (body: UpsertPortfolioItemRequest) => api.addPortfolioItem(body),
      onSuccess: invalidate,
    }),
    // DELETE /api/profiles/portfolio/:id: tira um trabalho.
    remove: useMutation({
      mutationFn: (id: number) => api.removePortfolioItem(id),
      onSuccess: invalidate,
    }),
    /**
     * Nova ordem (ADR 43): a lista muda na hora e os pedidos vão um de cada vez, na ordem dos
     * cliques. Se um falhar, a lista volta; ao fim da fila, recarrega do servidor.
     */
    reorder: useMutation({
      mutationKey: ['portfolio', 'order'],
      scope: { id: 'portfolio-order' },
      mutationFn: (ids: number[]) => api.reorderPortfolio(ids),
      // 1. Antes do pedido: cancela buscas em andamento, guarda a lista e já mostra a ordem nova.
      onMutate: async (ids) => {
        await qc.cancelQueries({ queryKey: ['portfolio'] });
        const previous = qc.getQueryData<PortfolioItem[]>(['portfolio']);
        if (previous) qc.setQueryData(['portfolio'], orderByIds(previous, ids));
        return { previous };
      },
      // 2. Falhou: volta a lista guardada.
      onError: (_error, _ids, context) => {
        if (context?.previous) qc.setQueryData(['portfolio'], context.previous);
      },
      // 3. Último pedido da fila: recarrega o portfólio e o perfil público.
      onSettled: () => {
        if (qc.isMutating({ mutationKey: ['portfolio', 'order'] }) === 1) {
          invalidate();
          void qc.invalidateQueries({ queryKey: ['publicFreelancer'] });
        }
      },
    }),
  };
}

// GET /api/admin/finance: o relatório financeiro do período; mostra o anterior até o novo
// chegar.
export const useAdminFinance = (q: {
  from?: string;
  to?: string;
  granularity: FinanceGranularity;
}) =>
  useQuery({
    queryKey: ['adminFinance', q] as const,
    queryFn: () => api.adminFinance(q),
    placeholderData: keepPreviousData,
  });

/** Uso no período (RF-081), com o mesmo recorte do financeiro. */
export const useAdminUsage = (q: { from?: string; to?: string; granularity: FinanceGranularity }) =>
  useQuery({
    queryKey: ['adminUsage', q] as const,
    queryFn: () => api.adminUsage(q),
    placeholderData: keepPreviousData,
  });

/**
 * Indicadores do painel (RF-076): consulta de novo a cada 30 s só com a aba visível (o TanStack
 * para em segundo plano e atualiza ao recuperar o foco). Polling e não socket: os números vêm de
 * muitas tabelas (usuários, contratos, ledger, saques, suporte) e um evento por mudança espalharia
 * avisos por todos os módulos; 30 s de atraso basta para um painel de acompanhamento.
 */
export const ADMIN_METRICS_REFRESH_MS = 30_000;
// GET /api/admin/metrics: os indicadores do painel, buscados de novo a cada 30 s.
export const useAdminMetrics = () =>
  useQuery({
    queryKey: qk.adminMetrics,
    queryFn: () => api.adminMetrics(),
    refetchInterval: ADMIN_METRICS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
// GET /api/admin/storage: o espaço usado pelos anexos e o último expurgo.
export const useAdminStorage = () =>
  useQuery({ queryKey: qk.adminStorage, queryFn: () => api.adminStorage() });

/** Saúde da moderação (ADR 47); recarrega quando a fila ou uma contestação muda. */
export const useModerationHealth = (days: number) =>
  useQuery({
    queryKey: qk.moderationHealth(days),
    queryFn: () => api.adminModerationHealth(days),
    placeholderData: keepPreviousData,
  });
// GET /api/admin/settings: os parâmetros da plataforma.
export const useAdminSettings = () =>
  useQuery({ queryKey: qk.adminSettings, queryFn: () => api.adminSettings() });
/** Comissão e prazos que a plataforma pratica agora (muda pelo painel admin). */
export const usePublicSettings = () =>
  useQuery({
    queryKey: qk.publicSettings,
    queryFn: () => api.publicSettings(),
    staleTime: 5 * 60_000,
  });
/**
 * Muda um parâmetro; recarrega o painel, o armazenamento (retenção), os públicos (taxa) e a saúde
 * da moderação (meta e chave do relatório diário, ADR 55).
 */
export function useUpdateSetting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ key, value }: { key: string; value: number | boolean }) =>
      api.adminUpdateSetting(key, value),
    onSuccess: () => {
      for (const key of [qk.adminSettings, qk.adminStorage, qk.publicSettings]) {
        void qc.invalidateQueries({ queryKey: key });
      }
      void qc.invalidateQueries({ queryKey: ['moderationHealth'] });
    },
  });
}
/** Expurgo imediato de anexos; ao terminar, o card de armazenamento é recarregado. */
export function usePurgeAttachments() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.adminPurgeAttachments(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.adminStorage }),
  });
}
// GET /api/admin/disputes: as disputas abertas, para o admin mediar.
export const useAdminDisputes = () =>
  useQuery({ queryKey: qk.adminDisputes, queryFn: () => api.adminDisputes() });

// POST /api/admin/disputes/:id/resolve: decide a disputa; recarrega as disputas, as
// métricas e as contratações.
export function useResolveDispute() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: ResolveDisputeRequest }) =>
      api.adminResolveDispute(id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.adminDisputes });
      void qc.invalidateQueries({ queryKey: qk.adminMetrics });
      void qc.invalidateQueries({ queryKey: qk.disputes });
      void qc.invalidateQueries({ queryKey: qk.contracts });
      void qc.invalidateQueries({ queryKey: ['contract'] });
    },
  });
}

// GET /api/admin/emails?limit=50: os últimos 50 e-mails da caixa de saída.
export const useAdminEmails = () =>
  useQuery({ queryKey: qk.adminEmails, queryFn: () => api.adminEmails(50) });

// GET /api/admin/deletion-requests?status=: os pedidos de exclusão, pendentes ou todos.
export const useAdminDeletionRequests = (status: 'pending' | 'all') =>
  useQuery({
    queryKey: qk.adminDeletions(status),
    queryFn: () => api.adminDeletionRequests(status),
  });

// POST /api/admin/deletion-requests/:id/complete ou /reject (nota opcional); recarrega a
// fila e as métricas.
export function useAdminDeletionAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      action,
      note,
    }: {
      id: number;
      action: 'complete' | 'reject';
      note?: string;
    }) => api.adminDeletionAction(id, action, note ? { note } : {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['adminDeletions'] });
      void qc.invalidateQueries({ queryKey: qk.adminMetrics });
    },
  });
}

// GET /api/admin/withdrawals?status=: os saques em aberto ou todos.
export const useAdminWithdrawals = (status: 'open' | 'all') =>
  useQuery({ queryKey: qk.adminWithdrawals(status), queryFn: () => api.adminWithdrawals(status) });

// POST /api/admin/withdrawals/:id/process, /complete ou /fail; recarrega a fila e as métricas.
export function useAdminWithdrawalAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      action,
      body,
    }: {
      id: number;
      action: 'process' | 'complete' | 'fail';
      body?: { gatewayRef?: string | null; reason?: string | null };
    }) => api.adminWithdrawalAction(id, action, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['adminWithdrawals'] });
      void qc.invalidateQueries({ queryKey: qk.adminMetrics });
    },
  });
}

/** Fila de moderação do admin (ADR 39). */
export const useAdminReports = (status: 'pending' | 'resolved') =>
  useQuery({ queryKey: qk.adminReports(status), queryFn: () => api.adminReports(status) });

/** Dispensar, resolver ou remover a imagem de um grupo de denúncias. */
export function useAdminReportAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      action,
      note,
    }: {
      id: number;
      action: AdminReportAction;
      note: string | null;
    }) => api.adminReportAction(id, action, { note }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['adminReports'] });
      void qc.invalidateQueries({ queryKey: qk.adminStorage });
      void qc.invalidateQueries({ queryKey: ['moderationHealth'] });
    },
  });
}

/** Imagens removidas da conta e a reincidência (ADR 41). */
export const useMyModeration = () =>
  useQuery({ queryKey: qk.myModeration, queryFn: () => api.myModeration() });

/** Contesta uma remoção; a lista do perfil recarrega com a contestação. */
export function useAppealRemoval() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, text }: { id: number; text: string }) => api.appealRemoval(id, text),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.myModeration });
    },
  });
}

/** Contestações na fila do admin (ADR 41). */
export const useAdminAppeals = (status: 'pending' | 'decided') =>
  useQuery({ queryKey: qk.adminAppeals(status), queryFn: () => api.adminAppeals(status) });

/**
 * Arquivo guardado de uma contestação. A rota não usa cache, então a cópia fica na memória e a
 * miniatura e o diálogo usam a mesma.
 */
export const useAppealImage = (id: number, enabled: boolean) =>
  useQuery({
    queryKey: ['appealImage', id],
    queryFn: async () => (await api.adminAppealImage(id)).blob,
    enabled,
    staleTime: Infinity,
    retry: false,
  });

/** Mantém ou reverte uma remoção contestada. */
export function useAdminAppealDecision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      decision,
      note,
    }: {
      id: number;
      decision: AppealDecision;
      note: string | null;
    }) => api.adminDecideAppeal(id, decision, { note }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['adminAppeals'] });
      void qc.invalidateQueries({ queryKey: ['moderationHealth'] });
      void qc.invalidateQueries({ queryKey: ['adminReports'] });
    },
  });
}

// POST /api/admin/users/:ulid/suspend, /ban ou /reactivate (não recarrega nada).
export function useModerateUser() {
  return useMutation({
    mutationFn: ({ ulid, action }: { ulid: string; action: 'suspend' | 'ban' | 'reactivate' }) =>
      api.adminModerateUser(ulid, action),
  });
}

/** Buscas salvas da conta (ADR 35). */
export const useSavedSearches = () =>
  useQuery({ queryKey: qk.savedSearches, queryFn: () => api.savedSearches() });

/** Criar, alterar (nome, alerta) e apagar buscas salvas; recarregam a lista. */
export function useSavedSearchMutations() {
  const qc = useQueryClient();
  // Recarrega a lista de buscas salvas.
  const done = (): void => void qc.invalidateQueries({ queryKey: qk.savedSearches });
  return {
    // POST /api/saved-searches: salva uma busca.
    create: useMutation({
      mutationFn: (body: CreateSavedSearchRequest) => api.createSavedSearch(body),
      onSuccess: done,
    }),
    // PATCH /api/saved-searches/:id: muda nome ou alerta da busca.
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: number } & UpdateSavedSearchRequest) =>
        api.updateSavedSearch(id, body),
      onSuccess: done,
    }),
    // DELETE /api/saved-searches/:id: apaga a busca.
    remove: useMutation({ mutationFn: (id: number) => api.deleteSavedSearch(id), onSuccess: done }),
  };
}

// ---------- Verificação em duas etapas (RF-090, ADR 66) ----------

/** A 2FA da própria conta: o Perfil mostra o cartão e o painel admin sabe se pode abrir. */
export const useMfaStatus = () =>
  useQuery({ queryKey: qk.mfaStatus, queryFn: () => api.mfaStatus() });

/**
 * Atendimento: a conta de um e-mail (null = nada buscado ainda). O 404 é resposta, não falha
 * passageira: sem nova tentativa.
 */
export const useAdminAccountLookup = (email: string | null) =>
  useQuery({
    queryKey: qk.adminAccountLookup(email ?? ''),
    queryFn: () => api.adminAccountLookup(email!),
    enabled: !!email,
    retry: false,
  });

/** Apaga o CPF de uma conta pelo atendimento (RF-020); a busca mostra a conta já sem ele. */
export function useAdminResetCpf() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ulid, reason }: { ulid: string; reason: string }) =>
      api.adminResetCpf(ulid, reason),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['adminAccountLookup'] }),
  });
}

/** Tira a 2FA de uma conta pelo atendimento; a busca mostra a conta já sem ela. */
export function useAdminResetMfa() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ulid, reason }: { ulid: string; reason: string }) =>
      api.adminResetMfa(ulid, reason),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['adminAccountLookup'] }),
  });
}
