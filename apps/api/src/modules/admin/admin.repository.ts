import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { pool } from '../../config/db';

export interface MetricsRow extends RowDataPacket {
  users: number;
  freelancers: number;
  contracts: number;
  completed_contracts: number;
  open_disputes: number;
  platform_fees: string;
  in_escrow: string;
  pending_withdrawals: number;
  pending_withdrawals_amount: string;
  overdue_withdrawals: number;
  deposits_total: string;
  users_balance: string;
  pending_deletions: number;
  support_open: number;
  support_awaiting_reply: number;
  support_sla_overdue: number;
}

export const adminRepository = {
  // Troca o status da conta (active, suspended, banned) pelo ulid; false se não achou o usuário.
  async setUserStatus(ulid: string, status: string): Promise<boolean> {
    const [res] = await pool.query<ResultSetHeader>(
      `UPDATE users SET status = :status WHERE ulid = :ulid`,
      { status, ulid },
    );
    return res.affectedRows > 0;
  },

  // Grava uma linha na trilha do admin (admin_actions): quem fez, o quê, em qual alvo e o motivo.
  async recordAction(
    adminId: number,
    action: string,
    targetType: string | null,
    targetId: number | null,
    description: string | null,
  ): Promise<void> {
    await pool.query<ResultSetHeader>(
      `INSERT INTO admin_actions (admin_id, action, target_type, target_id, description)
       VALUES (:adminId, :action, :targetType, :targetId, :description)`,
      { adminId, action, targetType, targetId, description },
    );
  },

  /** Resumo do painel. `now` é o relógio do fluxo (ADR 57): saque atrasado é o que passou dele. */
  async metrics(now: Date): Promise<MetricsRow> {
    const [rows] = await pool.query<MetricsRow[]>(
      `SELECT
         (SELECT COUNT(*) FROM users) AS users,
         (SELECT COUNT(*) FROM users WHERE role = 'freelancer') AS freelancers,
         (SELECT COUNT(*) FROM contracts) AS contracts,
         (SELECT COUNT(*) FROM contracts WHERE status = 'completed') AS completed_contracts,
         (SELECT COUNT(*) FROM disputes WHERE status IN ('open','under_review','awaiting_parties')) AS open_disputes,
         -- Receita = o que some na redistribuição interna do ledger de R$ (ADR 26): fecha com a liquidação real.
         -(SELECT COALESCE(SUM(amount + pending_delta), 0) FROM wallet_transactions
            WHERE reason NOT IN ('deposit', 'withdrawal', 'withdrawal_refund')) AS platform_fees,
         (SELECT COALESCE(SUM(balance_pending), 0) FROM wallets) AS in_escrow,
         (SELECT COUNT(*) FROM withdrawals WHERE status IN ('requested','processing')) AS pending_withdrawals,
         (SELECT COALESCE(SUM(amount), 0) FROM withdrawals WHERE status IN ('requested','processing')) AS pending_withdrawals_amount,
         -- Prazo gravado no pedido (RN-035) que já passou sem o saque ser pago.
         (SELECT COUNT(*) FROM withdrawals WHERE status IN ('requested','processing') AND due_at < :now) AS overdue_withdrawals,
         (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE kind = 'topup' AND status = 'paid') AS deposits_total,
         (SELECT COALESCE(SUM(balance), 0) FROM wallets) AS users_balance,
         (SELECT COUNT(*) FROM data_deletion_requests WHERE status IN ('pending','processing')) AS pending_deletions,
         -- Suporte (RF-076), só de conta viva: o chamado de conta anonimizada fica congelado.
         -- Em aberto = ainda não resolvido; aguardando resposta = a vez é da equipe (ninguém
         -- respondeu ou o titular voltou); SLA vencido = sem primeira resposta pública e prazo passado.
         (SELECT COUNT(*) FROM support_tickets t JOIN users o ON o.id = t.user_id AND o.deleted_at IS NULL
           WHERE t.status IN ('open','in_progress','waiting_user')) AS support_open,
         (SELECT COUNT(*) FROM support_tickets t JOIN users o ON o.id = t.user_id AND o.deleted_at IS NULL
           WHERE t.status IN ('open','in_progress')) AS support_awaiting_reply,
         (SELECT COUNT(*) FROM support_tickets t JOIN users o ON o.id = t.user_id AND o.deleted_at IS NULL
           WHERE t.status IN ('open','in_progress','waiting_user')
             AND t.first_response_at IS NULL AND t.sla_due_at <= :now) AS support_sla_overdue`,
      { now },
    );
    return rows[0]!;
  },
};
