import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { Notification } from '@escambo/types';
import { qk } from './hooks';
import { getSocket } from './socket';
import { useToast } from './toast';

/**
 * Mantém o app vivo em qualquer tela: notificações chegam pelo socket (sala `user:<id>`),
 * atualizam o badge do menu, avisam com um toast e invalidam o que mudou (contratações,
 * carteira, trocas, avaliações) — sem esperar o polling.
 */
export function useRealtimeNotifications(): void {
  const qc = useQueryClient();
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;

  useEffect(() => {
    const socket = getSocket();
    // Chegou notificação nova: recarrega o sino e, pelo tipo, o que ela mudou. No fim mostra o
    // título num toast (menos mensagem de chat com a Sala aberta).
    const onNotification = (n: Notification): void => {
      void qc.invalidateQueries({ queryKey: qk.notifications });
      // Desistência: recarrega as minhas, o perfil público e as Salas.
      if (n.type.startsWith('dropout_')) {
        void qc.invalidateQueries({ queryKey: qk.myDropouts });
        void qc.invalidateQueries({ queryKey: ['publicFreelancer'] });
        void qc.invalidateQueries({ queryKey: ['contract'] });
      }
      // ADR 57: os avisos de extensão e de disputa também mudam a Sala.
      if (
        n.type.startsWith('contract_') ||
        n.type.startsWith('milestone_') ||
        n.type.startsWith('deadline_') ||
        n.type.startsWith('dispute_')
      ) {
        void qc.invalidateQueries({ queryKey: qk.contracts });
        void qc.invalidateQueries({ queryKey: ['contract'] });
        void qc.invalidateQueries({ queryKey: qk.wallet });
        void qc.invalidateQueries({ queryKey: qk.gamification });
        // A conversa do par abre e fecha com as contratações e trocas dele (RF-062).
        void qc.invalidateQueries({ queryKey: ['chat'] });
      }
      // Missão cumprida (RF-066): o cartão, o XP e a posição no ranking mudam.
      if (n.type === 'mission_completed') {
        void qc.invalidateQueries({ queryKey: qk.missions });
        void qc.invalidateQueries({ queryKey: qk.gamification });
        void qc.invalidateQueries({ queryKey: qk.leaderboard });
      }
      // Troca: recarrega as trocas, as contratações e os chats.
      if (n.type.startsWith('barter_')) {
        void qc.invalidateQueries({ queryKey: qk.barters });
        void qc.invalidateQueries({ queryKey: qk.contracts });
        void qc.invalidateQueries({ queryKey: ['chat'] });
      }
      // Depósito ou saque: recarrega a carteira, o extrato, os depósitos e os saques.
      if (n.type.startsWith('deposit_') || n.type.startsWith('withdrawal_')) {
        void qc.invalidateQueries({ queryKey: qk.wallet });
        void qc.invalidateQueries({ queryKey: qk.walletTransactions });
        void qc.invalidateQueries({ queryKey: qk.deposits });
        void qc.invalidateQueries({ queryKey: qk.withdrawals });
        void qc.invalidateQueries({ queryKey: ['deposit'] });
      }
      // LGPD: recarrega os pedidos de cópia e de exclusão dos dados.
      if (n.type === 'export_ready' || n.type.startsWith('deletion_')) {
        void qc.invalidateQueries({ queryKey: qk.exportRequests });
        void qc.invalidateQueries({ queryKey: qk.deletionRequests });
      }
      // Serviço novo numa busca salva: recarrega as buscas salvas e os serviços.
      if (n.type === 'saved_search_match') {
        void qc.invalidateQueries({ queryKey: qk.savedSearches });
        void qc.invalidateQueries({ queryKey: ['services'] });
      }
      // Avaliação recebida: recarrega os perfis e as avaliações.
      if (n.type === 'review_received') {
        void qc.invalidateQueries({ queryKey: qk.profiles });
        void qc.invalidateQueries({ queryKey: ['reviews'] });
      }
      // Moderação: recarrega perfis, portfólio, perfil público e a lista de remoções.
      if (n.type === 'content_removed' || n.type === 'appeal_decided') {
        void qc.invalidateQueries({ queryKey: qk.profiles });
        void qc.invalidateQueries({ queryKey: ['portfolio'] });
        void qc.invalidateQueries({ queryKey: ['publicFreelancer'] });
        void qc.invalidateQueries({ queryKey: qk.myModeration });
        // Avaliação e mensagem removidas ou devolvidas (ADR 44).
        void qc.invalidateQueries({ queryKey: ['contract'] });
        void qc.invalidateQueries({ queryKey: ['reviews'] });
        void qc.invalidateQueries({ queryKey: ['chat'] });
      }
      // Mensagem de chat com a sala aberta já aparece no próprio chat; o resto avisa.
      const inRoom =
        n.type === 'chat_message' && window.location.pathname.startsWith('/contratos/');
      if (!inRoom) toastRef.current.info(n.title);
    };
    socket.on('notification:new', onNotification);
    return () => {
      socket.off('notification:new', onNotification);
    };
  }, [qc]);
}
