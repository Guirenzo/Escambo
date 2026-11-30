import type { BarterValueSource } from '@escambo/types';
import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { pool } from '../../config/db';
import { applyWalletEffect } from '../wallet/wallet.ledger';
import { walletRepository } from '../wallet/wallet.repository';
import { lockWalletRows, lockWalletUsers, lockWallets } from '../wallet/wallet.locks';
import { INCLUDED_REVISIONS } from '../contracts/deadline-grace';
import type { StatusChangeSource } from '../contracts/status-history';

export interface BarterRow extends RowDataPacket {
  id: number;
  ulid: string;
  proposer_id: number;
  receiver_id: number;
  offered_service_id: number | null;
  requested_service_id: number | null;
  offered_title?: string | null;
  requested_title?: string | null;
  offered_description: string | null;
  requested_description: string | null;
  estimated_value_offered: string;
  estimated_value_requested: string;
  /** RF-084: catálogo ou informado; NULL nas trocas anteriores à 1.45.0 (valores digitados). */
  offered_value_source?: BarterValueSource | null;
  requested_value_source?: BarterValueSource | null;
  cash_difference: string;
  cash_payer_id: number | null;
  platform_fee: string;
  torna_status: string;
  status: string;
  contract_offered_id: number | null;
  contract_requested_id: number | null;
  created_at: Date;
}

export interface BarterSettlement {
  row: BarterRow;
  status: 'completed' | 'disputed';
}

interface ContractSpec {
  ulid: string;
  clientId: number;
  freelancerId: number;
  serviceId: number | null;
  title: string;
  description: string;
  price: number;
}

/** Reserva da torna: sai do disponível do pagador e fica retida até a troca concluir. */
export interface TornaHold {
  userId: number;
  amount: number;
}

/** Serviço do catálogo citado na proposta: de quem é, se está no ar e o preço (RF-084). */
export interface CatalogService {
  userId: number;
  isActive: boolean;
  priceType: 'fixed' | 'hourly' | 'negotiable';
  /** null quando o serviço não tem preço (a combinar). */
  price: number | null;
}

export type AcceptResult =
  | { ok: true; contractOfferedId: number; contractRequestedId: number }
  | { ok: false; reason: 'conflict' | 'insufficient_balance' };

// Cria uma das contratações da troca já em `accepted`, modo barter, sem taxa (líquido = preço),
// e grava a 1ª linha do histórico. Roda na transação do aceite; devolve o id da contratação.
async function insertBarterContract(
  conn: PoolConnection,
  agreementId: number,
  acceptorId: number,
  source: StatusChangeSource,
  spec: ContractSpec,
): Promise<number> {
  const [res] = await conn.query<ResultSetHeader>(
    `INSERT INTO contracts
       (ulid, client_id, freelancer_id, service_id, title, description, price, platform_fee, freelancer_net, fee_percentage, revision_limit, status, payment_mode, barter_agreement_id, accepted_at)
     VALUES
       (:ulid, :clientId, :freelancerId, :serviceId, :title, :description, :price, 0, :price, 0, :revisionLimit, 'accepted', 'barter', :agreementId, NOW())`,
    { ...spec, agreementId, revisionLimit: INCLUDED_REVISIONS },
  );
  const contractId = res.insertId;
  await conn.query<ResultSetHeader>(
    `INSERT INTO contract_status_history (contract_id, changed_by, old_status, new_status, note, source)
     VALUES (:contractId, :acceptorId, NULL, 'accepted', 'Contrato gerado pela troca', :source)`,
    { contractId, acceptorId, source },
  );
  return contractId;
}

/** Reserva a torna na carteira do pagador (balance → balance_pending) e marca 'held'. */
async function holdTorna(
  conn: PoolConnection,
  agreementId: number,
  hold: TornaHold,
): Promise<boolean> {
  const ok = await applyWalletEffect(conn, {
    userId: hold.userId,
    balanceDelta: -hold.amount,
    pendingDelta: hold.amount,
    reason: 'barter_hold',
  });
  if (!ok) return false;
  await conn.query<ResultSetHeader>(
    `UPDATE barter_agreements SET torna_status = 'held' WHERE id = :id`,
    { id: agreementId },
  );
  return true;
}

/**
 * Devolve a torna reservada ao pagador (só se estiver 'held') e marca 'refunded'. A carteira só
 * recusa devolver um retido que deveria existir se ela está inconsistente (sem carteira ou retido
 * menor que a torna): isso é erro, não "o status mudou", e sobe como exceção para o rollback.
 */
async function refundTorna(
  conn: PoolConnection,
  row: BarterRow,
  relatedUserIds: readonly number[] = [],
): Promise<void> {
  if (row.torna_status !== 'held' || !row.cash_payer_id) return;
  await lockWallets(conn, [row.cash_payer_id], relatedUserIds);
  const amount = Number(row.cash_difference);
  const ok = await applyWalletEffect(conn, {
    userId: row.cash_payer_id,
    balanceDelta: amount,
    pendingDelta: -amount,
    reason: 'refund',
  });
  if (!ok) {
    throw new Error(
      `Troca ${row.id}: a carteira do usuário ${row.cash_payer_id} recusou a devolução da torna de ${amount} (retido inconsistente)`,
    );
  }
  await conn.query<ResultSetHeader>(
    `UPDATE barter_agreements SET torna_status = 'refunded' WHERE id = :id`,
    { id: row.id },
  );
}

/** Acordo + títulos dos serviços envolvidos (LEFT JOIN: serviço pode ter sido removido). */
const WITH_TITLES = `SELECT b.*, so.title AS offered_title, sr.title AS requested_title
         FROM barter_agreements b
         LEFT JOIN services so ON so.id = b.offered_service_id
         LEFT JOIN services sr ON sr.id = b.requested_service_id`;

// Lê a troca travando a linha (FOR UPDATE) até o fim da transação; undefined se não existe.
async function lockRow(conn: PoolConnection, id: number): Promise<BarterRow | undefined> {
  const [rows] = await conn.query<BarterRow[]>(
    `SELECT * FROM barter_agreements WHERE id = :id FOR UPDATE`,
    { id },
  );
  return rows[0];
}

// Antes da transação: garante que quem vai receber a torna já tem carteira criada.
// false se a troca não existe.
async function ensureTornaRecipient(id: number): Promise<boolean> {
  // As partes e o pagador são imutáveis; estado e valores continuam sob lockRow.
  const [parties] = await pool.query<RowDataPacket[]>(
    `SELECT proposer_id, receiver_id, cash_payer_id FROM barter_agreements WHERE id = :id`,
    { id },
  );
  const party = parties[0];
  if (!party) return false;
  if (party.cash_payer_id) {
    const recipientId =
      party.cash_payer_id === party.proposer_id ? party.receiver_id : party.proposer_id;
    await walletRepository.ensure(Number(recipientId));
  }
  return true;
}

// Marca a troca como concluída e, se a torna estava retida, liquida: sai do retido do pagador
// e o outro lado recebe torna menos taxa no disponível. Carteira recusando é erro (rollback).
async function completeWithTorna(
  conn: PoolConnection,
  row: BarterRow,
  relatedUserIds: readonly number[] = [],
): Promise<void> {
  await conn.query<ResultSetHeader>(
    `UPDATE barter_agreements SET status = 'completed', completed_at = NOW() WHERE id = :id`,
    { id: row.id },
  );
  if (row.torna_status === 'held' && row.cash_payer_id) {
    const torna = Number(row.cash_difference);
    const fee = Number(row.platform_fee);
    const receiverId = row.cash_payer_id === row.proposer_id ? row.receiver_id : row.proposer_id;
    await lockWallets(conn, [row.cash_payer_id, receiverId], relatedUserIds);
    const paid = await applyWalletEffect(conn, {
      userId: row.cash_payer_id,
      balanceDelta: 0,
      pendingDelta: -torna,
      reason: 'barter_payment',
    });
    const received = await applyWalletEffect(conn, {
      userId: receiverId,
      balanceDelta: Math.max(0, Math.round((torna - fee) * 100) / 100),
      pendingDelta: 0,
      reason: 'barter_in',
    });
    if (!paid || !received) {
      // Retido do pagador menor que a torna (ou carteira sumida): inconsistência, não corrida.
      throw new Error(
        `Troca ${row.id}: a carteira recusou a liquidação da torna de ${torna} (retido inconsistente)`,
      );
    }
    await conn.query<ResultSetHeader>(
      `UPDATE barter_agreements SET torna_status = 'paid' WHERE id = :id`,
      { id: row.id },
    );
  }
}

// Coloca a troca em disputa e devolve a torna retida ao pagador (refundTorna), na mesma conexão.
async function disputeWithRefund(
  conn: PoolConnection,
  row: BarterRow,
  relatedUserIds: readonly number[] = [],
): Promise<void> {
  await conn.query<ResultSetHeader>(
    `UPDATE barter_agreements SET status = 'disputed' WHERE id = :id`,
    { id: row.id },
  );
  await refundTorna(conn, row, relatedUserIds);
}

export const barterRepository = {
  ensureTornaRecipient,

  /** Trava o acordo e, para conclusão, os dois contratos antes de ler o estado do outro lado. */
  async prepareDisputeSettlement(
    conn: PoolConnection,
    agreementId: number,
    contractId: number,
    finalStatus: 'completed' | 'cancelled',
  ): Promise<BarterSettlement | null> {
    const row = await lockRow(conn, agreementId);
    if (row?.status !== 'active') return null;
    if (finalStatus === 'cancelled') return { row, status: 'disputed' };

    const ids = [row.contract_offered_id, row.contract_requested_id];
    if (ids.some((id) => id == null) || !ids.includes(contractId)) return null;
    const [linked] = await conn.query<RowDataPacket[]>(
      `SELECT id, status FROM contracts WHERE id IN (:ids) ORDER BY id FOR UPDATE`,
      { ids },
    );
    const other = linked.find((contract) => Number(contract.id) !== contractId);
    return linked.length === 2 && other?.status === 'completed'
      ? { row, status: 'completed' }
      : null;
  },

  /** Executa a liquidação na transação de quem resolveu a disputa. */
  async applyDisputeSettlement(
    conn: PoolConnection,
    { row, status }: BarterSettlement,
    adminId: number,
  ): Promise<void> {
    if (status === 'completed') await completeWithTorna(conn, row, [adminId]);
    else await disputeWithRefund(conn, row, [adminId]);
  },

  /**
   * Cria a proposta; quando o proponente é quem paga a torna, reserva o valor na mesma
   * transação (retorna null se não há saldo — nada é criado).
   */
  async create(
    data: {
      ulid: string;
      proposerId: number;
      receiverId: number;
      offeredServiceId: number | null;
      requestedServiceId: number | null;
      offeredDescription: string | null;
      requestedDescription: string | null;
      estimatedValueOffered: number;
      estimatedValueRequested: number;
      offeredValueSource: BarterValueSource;
      requestedValueSource: BarterValueSource;
      cashDifference: number;
      cashPayerId: number | null;
      platformFee: number;
      tornaStatus: 'none' | 'pending';
    },
    hold: TornaHold | null,
  ): Promise<number | null> {
    if (hold) await walletRepository.ensure(hold.userId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // As FKs do acordo não podem adquirir users numa ordem diferente da financeira.
      await lockWalletUsers(conn, [
        data.proposerId,
        data.receiverId,
        ...(data.cashPayerId ? [data.cashPayerId] : []),
        ...(hold ? [hold.userId] : []),
      ]);
      const [res] = await conn.query<ResultSetHeader>(
        `INSERT INTO barter_agreements
           (ulid, proposer_id, receiver_id, offered_service_id, requested_service_id,
            offered_description, requested_description, estimated_value_offered, estimated_value_requested,
            offered_value_source, requested_value_source,
            cash_difference, cash_payer_id, platform_fee, torna_status)
         VALUES
           (:ulid, :proposerId, :receiverId, :offeredServiceId, :requestedServiceId,
            :offeredDescription, :requestedDescription, :estimatedValueOffered, :estimatedValueRequested,
            :offeredValueSource, :requestedValueSource,
            :cashDifference, :cashPayerId, :platformFee, :tornaStatus)`,
        data,
      );
      const id = res.insertId;
      if (hold) await lockWalletRows(conn, [hold.userId]);
      if (hold && !(await holdTorna(conn, id, hold))) {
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

  /**
   * O destinatário pode receber proposta: a conta existe, não foi excluída e não está suspensa nem
   * banida (a mesma regra da contratação direta). Suspensa ou banida não entra para responder, e a
   * torna reservada pelo proponente ficaria presa até ele cancelar.
   */
  async canReceiveProposal(id: number): Promise<boolean> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT id FROM users
        WHERE id = :id AND deleted_at IS NULL AND status NOT IN ('suspended', 'banned')
          AND role <> 'admin'
        LIMIT 1`,
      { id },
    );
    return rows.length > 0;
  },

  /**
   * Serviço do catálogo, com o dono, se está no ar (pausado não aceita proposta, RN-013) e o preço
   * que estima aquele lado da troca (RF-084), ou null se ele não existe ou foi removido.
   */
  async findCatalogService(id: number): Promise<CatalogService | null> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT user_id, is_active, price_type, price
         FROM services WHERE id = :id AND deleted_at IS NULL LIMIT 1`,
      { id },
    );
    const row = rows[0];
    return row
      ? {
          userId: Number(row.user_id),
          isActive: Boolean(Number(row.is_active)),
          priceType: row.price_type as CatalogService['priceType'],
          price: row.price == null ? null : Number(row.price),
        }
      : null;
  },

  // Uma troca pelo id, com os títulos dos serviços; undefined se não existe.
  async findById(id: number): Promise<BarterRow | undefined> {
    const [rows] = await pool.query<BarterRow[]>(`${WITH_TITLES} WHERE b.id = :id LIMIT 1`, {
      id,
    });
    return rows[0];
  },

  // Trocas em que o usuário é proponente ou receptor, das mais novas primeiro, uma página.
  async listForUser(userId: number, limit: number, offset: number): Promise<BarterRow[]> {
    const [rows] = await pool.query<BarterRow[]>(
      `${WITH_TITLES}
        WHERE b.proposer_id = :userId OR b.receiver_id = :userId
        ORDER BY b.created_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      { userId },
    );
    return rows;
  },

  /**
   * Recusa/cancela uma troca ainda 'proposed' e devolve a torna se estava reservada —
   * tudo numa transação. Retorna false só se o status já mudou; a carteira recusar a
   * devolução é exceção (desfaz tudo).
   */
  async setStatusFromProposed(id: number, to: 'rejected' | 'cancelled'): Promise<boolean> {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const row = await lockRow(conn, id);
      if (!row || row.status !== 'proposed') {
        await conn.rollback();
        return false;
      }
      await conn.query<ResultSetHeader>(
        `UPDATE barter_agreements SET status = :to WHERE id = :id`,
        { to, id },
      );
      await refundTorna(conn, row);
      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  /**
   * Aceita a troca: gera os 2 contratos recíprocos, reserva a torna (quando ainda pendente)
   * e ativa a troca — tudo em UMA transação (RNF-038 / RN-066 / RN-067).
   */
  async accept(params: {
    agreementId: number;
    acceptorId: number;
    contractOffered: ContractSpec;
    contractRequested: ContractSpec;
    /** Reserva a fazer agora (torna ainda 'pending'); null quando já reservada ou sem torna. */
    hold: TornaHold | null;
    /** Origem das linhas do histórico dos dois contratos gerados (status-history.ts). */
    source: StatusChangeSource;
  }): Promise<AcceptResult> {
    if (params.hold) await walletRepository.ensure(params.hold.userId);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      // 1. Ativa a troca só se ainda está proposta (senão, conflict).
      const [upd] = await conn.query<ResultSetHeader>(
        `UPDATE barter_agreements SET status = 'active', accepted_at = NOW()
          WHERE id = :id AND status = 'proposed'`,
        { id: params.agreementId },
      );
      if (upd.affectedRows === 0) {
        await conn.rollback();
        return { ok: false, reason: 'conflict' };
      }

      // 2. Trava as contas e reserva a torna pendente (sem saldo: insufficient_balance).
      await lockWalletUsers(conn, [
        params.acceptorId,
        params.contractOffered.clientId,
        params.contractOffered.freelancerId,
        params.contractRequested.clientId,
        params.contractRequested.freelancerId,
        ...(params.hold ? [params.hold.userId] : []),
      ]);
      if (params.hold) await lockWalletRows(conn, [params.hold.userId]);
      if (params.hold && !(await holdTorna(conn, params.agreementId, params.hold))) {
        await conn.rollback();
        return { ok: false, reason: 'insufficient_balance' };
      }

      // 3. Cria as duas contratações recíprocas e liga os ids na troca.
      const offeredId = await insertBarterContract(
        conn,
        params.agreementId,
        params.acceptorId,
        params.source,
        params.contractOffered,
      );
      const requestedId = await insertBarterContract(
        conn,
        params.agreementId,
        params.acceptorId,
        params.source,
        params.contractRequested,
      );

      await conn.query<ResultSetHeader>(
        `UPDATE barter_agreements
            SET contract_offered_id = :offeredId, contract_requested_id = :requestedId
          WHERE id = :id`,
        { offeredId, requestedId, id: params.agreementId },
      );

      await conn.commit();
      return { ok: true, contractOfferedId: offeredId, contractRequestedId: requestedId };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  /**
   * Conclui a troca (os dois contratos aprovados) e LIQUIDA a torna reservada: o pagador deixa
   * de ter o valor retido, o outro lado recebe torna − taxa no disponível, e a plataforma
   * fica com a taxa. Uma transação; false se a troca já não estava ativa, exceção (com rollback)
   * se a carteira recusar a liquidação.
   */
  async completeAndRelease(id: number): Promise<boolean> {
    if (!(await ensureTornaRecipient(id))) return false;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const row = await lockRow(conn, id);
      if (!row || row.status !== 'active') {
        await conn.rollback();
        return false;
      }
      await completeWithTorna(conn, row);
      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },

  /**
   * Um dos contratos foi cancelado: a troca entra em disputa (RN-067) e a torna reservada volta
   * ao pagador — o dinheiro não fica preso enquanto a troca está quebrada. False se a troca já
   * não estava ativa; a carteira recusar a devolução é exceção (com rollback).
   */
  async disputeAndRefund(id: number): Promise<boolean> {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const row = await lockRow(conn, id);
      if (!row || row.status !== 'active') {
        await conn.rollback();
        return false;
      }
      await disputeWithRefund(conn, row);
      await conn.commit();
      return true;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  },
};
