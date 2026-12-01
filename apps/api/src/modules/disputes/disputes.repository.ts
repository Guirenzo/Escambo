import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import type { BrazilTimezone } from '@escambo/types';
import { pool } from '../../config/db';
import { clock } from '../../utils/clock';
import { barterRepository, type BarterSettlement } from '../barter/barter.repository';
import { CLOSE_PENDING_EXTENSION } from '../contracts/deadline-sql';
import { contractsRepository } from '../contracts/contracts.repository';
import { clientZoneOf, freelancerZoneOf } from '../contracts/contract-zones';
import { recoverDeliveryRules } from '../contracts/delivery-snapshots';
import { disputeOpensAt, windowFacts } from '../contracts/dispute-window';
import type { StatusChangeSource } from '../contracts/status-history';
import { applyWalletEffect } from '../wallet/wallet.ledger';
import { lockWallets } from '../wallet/wallet.locks';

export interface DisputeRow extends RowDataPacket {
  id: number;
  ulid: string;
  contract_id: number;
  opened_by: number;
  reason: string;
  description: string;
  status: string;
  resolution: string | null;
  refund_percentage: number | null;
  created_at: Date;
}

const OPEN_STATUSES = "('open', 'under_review', 'awaiting_parties')";
const DISPUTABLE_STATUSES = ['accepted', 'in_progress', 'delivered', 'revision_requested'];

interface DisputeDraft {
  ulid: string;
  contractId: number;
  openedBy: number;
  reason: string;
  description: string;
}
export type ManualDisputeResult =
  | { id: number }
  | { refused: 'not_disputable' }
  | { refused: 'too_early'; opensAt: Date | null; requesterZone: BrazilTimezone };

/** O contrato já está travado; quem chama controla commit/rollback. */
async function openInTx(
  conn: PoolConnection,
  d: DisputeDraft,
  oldStatus: string,
  now: Date,
  source: StatusChangeSource,
  guard = '',
): Promise<number | null> {
  const [upd] = await conn.query<ResultSetHeader>(
    `UPDATE contracts c SET c.status = 'disputed', ${CLOSE_PENDING_EXTENSION('c')}
      WHERE c.id = :contractId AND c.status = :oldStatus ${guard}`,
    { contractId: d.contractId, oldStatus, now },
  );
  if (upd.affectedRows === 0) return null;
  const [res] = await conn.query<ResultSetHeader>(
    `INSERT INTO disputes (ulid, contract_id, opened_by, reason, description)
     VALUES (:ulid, :contractId, :openedBy, :reason, :description)`,
    { ...d },
  );
  await conn.query<ResultSetHeader>(
    `INSERT INTO contract_status_history (contract_id, changed_by, old_status, new_status, note, source)
     VALUES (:contractId, :openedBy, :oldStatus, 'disputed', 'Disputa aberta', :source)`,
    { contractId: d.contractId, openedBy: d.openedBy, oldStatus, source },
  );
  return res.insertId;
}

export const disputesRepository = {
  /**
   * Abre a disputa e coloca o contrato em 'disputed' (bloqueia o escrow — RN-038), atômico. O
   * status anterior vai para a linha do tempo, e um pedido de extensão pendente se encerra. A
   * disputa automática (RN-029) passa `guard`: a gravação repete o que o job leu (ADR 57), e
   * `source: 'system'`: a plataforma abre em nome do cliente.
   */
  async create(
    d: DisputeDraft,
    opts: { guard?: string; now?: Date; source: StatusChangeSource },
  ): Promise<number | null> {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Trava a contratação e confere o status; depois abre a disputa (openInTx) e faz o COMMIT.
      const [current] = await conn.query<RowDataPacket[]>(
        `SELECT status FROM contracts WHERE id = :contractId FOR UPDATE`,
        { contractId: d.contractId },
      );
      const oldStatus = current[0]?.status as string | undefined;
      if (!oldStatus || !DISPUTABLE_STATUSES.includes(oldStatus)) {
        await conn.rollback();
        return null;
      }
      const id = await openInTx(
        conn,
        d,
        oldStatus,
        opts.now ?? clock.now(),
        opts.source,
        opts.guard,
      );
      if (id === null) {
        await conn.rollback();
        return null;
      }
      await conn.commit();
      return id;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  /** RN-062: o relógio e a janela vêm da leitura feita depois da espera pela contratação. */
  async createManual(d: DisputeDraft, source: StatusChangeSource): Promise<ManualDisputeResult> {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Trava a contratação e confere se o status permite disputa.
      const [current] = await conn.query<RowDataPacket[]>(
        'SELECT status FROM contracts WHERE id = :contractId FOR UPDATE',
        { contractId: d.contractId },
      );
      const oldStatus = current[0]?.status as string | undefined;
      if (!oldStatus || !DISPUTABLE_STATUSES.includes(oldStatus)) {
        await conn.rollback();
        return { refused: 'not_disputable' };
      }
      await recoverDeliveryRules(conn, d.contractId);
      const row = await contractsRepository.findById(d.contractId, conn);
      if (!row) {
        await conn.rollback();
        return { refused: 'not_disputable' };
      }
      // Antes da hora de abertura da janela (disputeOpensAt): recusa como too_early.
      const opensAt = disputeOpensAt(windowFacts(row));
      const now = clock.now();
      if (!opensAt || now.getTime() < opensAt.getTime()) {
        await conn.rollback();
        return {
          refused: 'too_early',
          opensAt,
          requesterZone: row.client_id === d.openedBy ? clientZoneOf(row) : freelancerZoneOf(row),
        };
      }
      const id = await openInTx(conn, d, oldStatus, now, source);
      if (id === null) {
        await conn.rollback();
        return { refused: 'not_disputable' };
      }
      await conn.commit();
      return { id };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  // Uma disputa pelo id; undefined se não existe.
  async findById(id: number): Promise<DisputeRow | undefined> {
    const [rows] = await pool.query<DisputeRow[]>(`SELECT * FROM disputes WHERE id = :id LIMIT 1`, {
      id,
    });
    return rows[0];
  },

  // Disputas das contratações em que o usuário é cliente ou freelancer, das mais novas primeiro.
  async listForUser(userId: number): Promise<DisputeRow[]> {
    const [rows] = await pool.query<DisputeRow[]>(
      `SELECT d.* FROM disputes d
         JOIN contracts c ON c.id = d.contract_id
        WHERE c.client_id = :userId OR c.freelancer_id = :userId
        ORDER BY d.id DESC`,
      { userId },
    );
    return rows;
  },

  // Disputas ainda em aberto (open, under_review, awaiting_parties), das mais antigas primeiro.
  async listOpen(): Promise<DisputeRow[]> {
    const [rows] = await pool.query<DisputeRow[]>(
      `SELECT * FROM disputes WHERE status IN ${OPEN_STATUSES} ORDER BY id ASC`,
    );
    return rows;
  },

  /**
   * Resolve a disputa aplicando a decisão de escrow em UMA transação (RN-063 / RNF-038):
   * atualiza a disputa, o contrato, as carteiras (freelancer E cliente, em R$ ou créditos)
   * e grava histórico + admin_action. Retorna false se a disputa já mudou ou se alguma
   * carteira não comporta o movimento (nada é aplicado).
   */
  async resolve(p: {
    disputeId: number;
    adminId: number;
    contractId: number;
    freelancerId: number;
    clientId: number;
    paymentMode: string;
    /** Quanto está retido para o freelancer (R$ líquido ou créditos). */
    escrowNet: number;
    releaseToFreelancer: number;
    refundToClient: number;
    contractFinalStatus: 'completed' | 'cancelled';
    barterAgreementId?: number;
    resolution: string;
    refundPercentage: number | null;
    note: string | null;
    /** A decisão do admin é ação de pessoa (`user`); o relatório de uso tira admins pelo papel. */
    source: StatusChangeSource;
  }): Promise<false | { barterSettlement: BarterSettlement | null }> {
    if (p.barterAgreementId !== undefined && p.contractFinalStatus === 'completed') {
      await barterRepository.ensureTornaRecipient(p.barterAgreementId);
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // Ordem das travas em uma troca: acordo, contratos, disputa, contas e carteiras.
      const barterSettlement =
        p.barterAgreementId === undefined
          ? null
          : await barterRepository.prepareDisputeSettlement(
              conn,
              p.barterAgreementId,
              p.contractId,
              p.contractFinalStatus,
            );
      // O agregado vem antes da disputa e das contas; resolved_by também referencia users.
      await conn.query('SELECT id FROM contracts WHERE id = :contractId FOR UPDATE', {
        contractId: p.contractId,
      });
      const [current] = await conn.query<RowDataPacket[]>(
        'SELECT status FROM disputes WHERE id = :disputeId FOR UPDATE',
        { disputeId: p.disputeId },
      );
      if (!current[0] || current[0].status === 'resolved') {
        await conn.rollback();
        return false;
      }
      const walletUserIds =
        ['cash', 'credits'].includes(p.paymentMode) && p.escrowNet > 0
          ? [p.freelancerId, ...(p.refundToClient > 0 ? [p.clientId] : [])]
          : [];
      if (barterSettlement) {
        await barterRepository.applyDisputeSettlement(conn, barterSettlement, p.adminId);
      }
      await lockWallets(conn, walletUserIds, [p.adminId]);
      // Marca a disputa como resolvida (só se ainda não estava).
      const [upd] = await conn.query<ResultSetHeader>(
        `UPDATE disputes
            SET status = 'resolved', resolution = :resolution, refund_percentage = :refundPercentage,
                resolved_by = :adminId, resolution_note = :note, resolved_at = NOW()
          WHERE id = :disputeId AND status <> 'resolved'`,
        {
          resolution: p.resolution,
          refundPercentage: p.refundPercentage,
          adminId: p.adminId,
          note: p.note,
          disputeId: p.disputeId,
        },
      );
      if (upd.affectedRows === 0) {
        await conn.rollback();
        return false;
      }

      // Encerra a contratação: completed ou cancelled, com a data na coluna certa.
      const tsColumn = p.contractFinalStatus === 'completed' ? 'completed_at' : 'cancelled_at';
      await conn.query<ResultSetHeader>(
        `UPDATE contracts SET status = :status, ${tsColumn} = NOW() WHERE id = :contractId`,
        { status: p.contractFinalStatus, contractId: p.contractId },
      );

      // Em R$: o retido do freelancer sai inteiro; ele recebe a parte dele e o cliente o reembolso.
      if (p.paymentMode === 'cash' && p.escrowNet > 0) {
        const okF = await applyWalletEffect(conn, {
          userId: p.freelancerId,
          pendingDelta: -p.escrowNet,
          balanceDelta: p.releaseToFreelancer,
          reason: p.releaseToFreelancer > 0 ? 'escrow_release' : 'escrow_refund',
          contractId: p.contractId,
        });
        const okC =
          p.refundToClient <= 0 ||
          (await applyWalletEffect(conn, {
            userId: p.clientId,
            pendingDelta: 0,
            balanceDelta: p.refundToClient,
            reason: 'refund',
            contractId: p.contractId,
          }));
        if (!okF || !okC) {
          await conn.rollback();
          return false;
        }
      } else if (p.paymentMode === 'credits' && p.escrowNet > 0) {
        // Time-bank: mesma decisão, em créditos, com ledger de créditos.
        const moves = [
          {
            userId: p.freelancerId,
            pending: -p.escrowNet,
            balance: p.releaseToFreelancer,
            reason: p.releaseToFreelancer > 0 ? 'escrow_release' : 'escrow_refund',
          },
          { userId: p.clientId, pending: 0, balance: p.refundToClient, reason: 'refund' },
        ].filter((m) => m.pending !== 0 || m.balance !== 0);
        for (const m of moves) {
          const [c] = await conn.query<ResultSetHeader>(
            `UPDATE wallets
                SET credits_pending = credits_pending + :pending,
                    credits_balance = credits_balance + :balance
              WHERE user_id = :userId
                AND credits_pending + :pending >= 0
                AND credits_balance + :balance >= 0`,
            { pending: m.pending, balance: m.balance, userId: m.userId },
          );
          if (c.affectedRows === 0) {
            await conn.rollback();
            return false;
          }
          const [rows] = await conn.query<RowDataPacket[]>(
            `SELECT credits_balance + credits_pending AS total FROM wallets WHERE user_id = :userId`,
            { userId: m.userId },
          );
          await conn.query<ResultSetHeader>(
            `INSERT INTO credit_transactions (user_id, amount, balance_after, reason, contract_id)
             VALUES (:userId, :amount, :after, :reason, :contractId)`,
            {
              userId: m.userId,
              amount: m.pending + m.balance,
              after: Number(rows[0]!.total),
              reason: m.reason,
              contractId: p.contractId,
            },
          );
        }
      }

      // Linha do tempo da contratação e registro da ação do admin; depois o COMMIT.
      await conn.query<ResultSetHeader>(
        `INSERT INTO contract_status_history (contract_id, changed_by, old_status, new_status, note, source)
         VALUES (:contractId, :adminId, 'disputed', :status, :note, :source)`,
        {
          contractId: p.contractId,
          adminId: p.adminId,
          status: p.contractFinalStatus,
          note: `Disputa resolvida: ${p.resolution}`,
          source: p.source,
        },
      );

      await conn.query<ResultSetHeader>(
        `INSERT INTO admin_actions (admin_id, action, target_type, target_id, description)
         VALUES (:adminId, 'dispute_resolved', 'dispute', :disputeId, :description)`,
        { adminId: p.adminId, disputeId: p.disputeId, description: `resolution=${p.resolution}` },
      );

      await conn.commit();
      return { barterSettlement };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },
};
