import type { BrazilTimezone } from '@escambo/types';
import type { ResultSetHeader, RowDataPacket } from 'mysql2';
import { inTransaction, pool } from '../config/db';
import { logger } from '../config/logger';
import {
  DEFAULT_DEADLINE_GRACE_HOURS,
  DEFAULT_EXTENSION_RESPONSE_HOURS,
  DEFAULT_PROPOSAL_EXPIRY_HOURS,
  DEFAULT_TACIT_APPROVAL_DAYS,
  extensionRespondBy,
  graceEndFrom,
} from '../modules/contracts/deadline-grace';
import { CLOSE_PENDING_EXTENSION, rn029Eligible } from '../modules/contracts/deadline-sql';
import { DISPUTE_TACIT_MARGIN_MS } from '../modules/contracts/dispute-window';
import { settingsRepository } from '../modules/settings/settings.repository';
import { clock } from '../utils/clock';
import { floorSecond, humanize, lastHumanAtOrBefore } from '../utils/human-hours';
import { timezoneOf } from '../utils/timezone';
import {
  repairDeliveryRules,
  repairOfferRules,
  type RepairDeliveryRulesResult,
  type RepairOfferRulesResult,
} from './repair-contract-rules';

/**
 * Reparo dos prazos (ADR 57): preenche, em Node e com as MESMAS funções de hora que a API usa ao
 * gravar, as colunas que as contratações de antes da 0027 não têm, e acerta o que a API antiga
 * possa gravar durante o deploy. Roda no fim do `db:migrate` e em toda rodada dos jobs (primeiro
 * da lista). Idempotente: cada UPDATE repete o predicado da leitura (`<coluna> IS NULL`; nas
 * revisões, também a hora anterior à última entrega), e normalmente nada é tocado.
 *
 *  1. carência sem aviso (extensão aceita pela API antiga)            → grace_ends_at = NULL
 *  2. contador de pedidos zerado com pedido visível                   → 1 (conservador)
 *  3. pedido pendente fora da vez de quem entrega                      → 'closed'
 *  4. pedido pendente sem hora de resposta                            → horas vigentes (padrão 48)
 *  5. aviso dado sem o fim da carência, com o prazo cobrando          → aviso + carência vigente
 *  6. proposta sem validade                                           → criação + horas vigentes
 *  7. entrega única sem a hora da aprovação tácita                    → última entrega + dias
 *  8. marco entregue sem a hora da aprovação tácita                   → entrega do marco + dias
 *  9. contratação em revisão sem a hora do pedido, ou com a de outro ciclo (ADR 58) → histórico
 * 10. marco em revisão sem a hora do pedido, ou com a de outro ciclo (ADR 58)       → histórico
 *     (só com o título único na contratação), ou agora
 * ADR 61: antes de 7/8, recupera a primeira entrega e congela a abertura da disputa com a
 * tácita antiga conhecida; ao final, recupera a oferta 1 e fecha ofertas da API antiga.
 * Os instantes calculados passam pela hora humana no fuso ATUAL de quem é afetado. Toda escrita é
 * pela chave primária, repetindo o predicado da leitura: a mesma ordem de trava da API (linha
 * primeiro, índice depois), e um deadlock ou espera de trava só adia aquela linha para a próxima
 * rodada, sem derrubar o reparo nem a ação de quem está usando.
 */

const H = 3_600_000;
const DAY = 24 * H;
const BATCH = 200;

// O lote de snapshots pode acabar antes do lote de tácitas. Uma tácita calculada hoje não
// pode parecer histórica na próxima rodada. O fallback antigo só vale sem evidência alguma.
const noDeliveryEvidence = (alias: string): string =>
  `${alias}.first_delivery_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.contract_id = ${alias}.id)
   AND NOT EXISTS (SELECT 1 FROM contract_milestones m2
                    WHERE m2.contract_id = ${alias}.id AND m2.delivered_at IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM contract_status_history h2 WHERE h2.contract_id = ${alias}.id
                    AND (h2.new_status = 'delivered' OR h2.note LIKE 'Marco «%» entregue:%'))`;
// Trecho SQL: a contratação já tem a abertura da disputa gravada, ou não tem entrega nenhuma.
const singleSnapshotReady = (alias: string): string =>
  `(${alias}.delivery_dispute_opens_at IS NOT NULL OR (${noDeliveryEvidence(alias)}))`;
// Trecho SQL do marco: abertura da disputa gravada, ou marco e contratação sem entrega nenhuma.
const milestoneSnapshotReady = (milestone: string, contract: string): string =>
  `(${milestone}.dispute_opens_at IS NOT NULL OR
     (${milestone}.delivered_at IS NULL AND ${noDeliveryEvidence(contract)}))`;

export interface RepairDeadlinesResult extends RepairDeliveryRulesResult, RepairOfferRulesResult {
  graceWithoutNotice: number;
  requestCounters: number;
  closedExtensions: number;
  respondBy: number;
  graceEnds: number;
  proposalExpiry: number;
  approvalDue: number;
  milestoneApprovalDue: number;
  /** ADR 58: revisões em aberto sem a hora do pedido, ou com a de outro ciclo (a do histórico, ou agora). */
  revisionRequested: number;
  /** ADR 58: marcos em revisão sem a hora do pedido (a da nota do histórico, ou agora). */
  milestoneRevisionRequested: number;
}

// Roda o SELECT e chama fix em cada linha, uma por vez. Devolve quantas linhas o fix consertou.
async function each<T extends RowDataPacket>(
  sql: string,
  params: Record<string, Date | number | string | null>,
  fix: (row: T) => Promise<boolean>,
): Promise<number> {
  const [rows] = await pool.query<T[]>(sql, params);
  let n = 0;
  for (const row of rows) if (await fix(row)) n++;
  return n;
}

// Roda um UPDATE e diz se mudou alguma linha. Deadlock ou espera de trava vira false (a linha fica
// para a próxima rodada); outro erro sobe.
async function update(
  sql: string,
  params: Record<string, Date | number | string | null>,
): Promise<boolean> {
  try {
    const [res] = await pool.query<ResultSetHeader>(sql, params);
    return res.affectedRows > 0;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT') {
      logger.warn({ code, params }, 'reparo dos prazos: linha adiada para a próxima rodada');
      return false;
    }
    throw err;
  }
}

/** A hora achada (ou `fallback`), nunca antes de `floor`. */
function latest(found: unknown, floor: unknown, fallback: Date): Date {
  const at = found ? new Date(found as Date) : fallback;
  const min = floor ? new Date(floor as Date) : null;
  return min && min.getTime() > at.getTime() ? min : at;
}

/** A tácita inferida não encerra o contrato antes da margem da abertura histórica recuperada. */
function repairedApprovalDue(
  deliveredAt: Date,
  days: number,
  zone: BrazilTimezone,
  opensAt: Date | null | undefined,
): Date {
  const computed = deliveredAt.getTime() + days * DAY;
  const earliest = opensAt ? new Date(opensAt).getTime() + DISPUTE_TACIT_MARGIN_MS : computed;
  return floorSecond(humanize(new Date(Math.max(computed, earliest)), zone));
}

// Job de reparo dos prazos: primeiro da lista do scheduler e também chamado no fim do db:migrate.
// Faz os passos 1 a 10 do topo, em lotes de BATCH, e devolve quantas linhas cada passo consertou.
export async function runRepairDeadlines(now: Date = clock.now()): Promise<RepairDeadlinesResult> {
  // Configurações vigentes: carência, validade da proposta, dias da tácita e resposta à extensão.
  const [graceHours, expiryHours, tacitDays, extensionHours] = await Promise.all([
    settingsRepository.getNumber('deadline_grace_hours', DEFAULT_DEADLINE_GRACE_HOURS),
    settingsRepository.getNumber('proposal_expiry_hours', DEFAULT_PROPOSAL_EXPIRY_HOURS),
    settingsRepository.getNumber('tacit_approval_days', DEFAULT_TACIT_APPROVAL_DAYS),
    settingsRepository.getNumber('extension_response_hours', DEFAULT_EXTENSION_RESPONSE_HOURS),
  ]);

  // 1. Carência gravada sem o aviso de atraso: limpa grace_ends_at.
  const GRACE_WITHOUT_NOTICE = 'grace_ends_at IS NOT NULL AND overdue_notified_at IS NULL';
  const graceWithoutNotice = await each<RowDataPacket>(
    `SELECT id FROM contracts WHERE ${GRACE_WITHOUT_NOTICE} LIMIT ${BATCH}`,
    {},
    (row) =>
      update(
        `UPDATE contracts SET grace_ends_at = NULL WHERE id = :id AND ${GRACE_WITHOUT_NOTICE}`,
        {
          id: row.id,
        },
      ),
  );
  // 2. Contador de pedidos de extensão zerado com pedido visível: vira 1.
  const ZERO_COUNTER =
    "extension_requests = 0 AND extension_status IN ('pending', 'accepted', 'declined')";
  const requestCounters = await each<RowDataPacket>(
    `SELECT id FROM contracts WHERE ${ZERO_COUNTER} LIMIT ${BATCH}`,
    {},
    (row) =>
      update(`UPDATE contracts SET extension_requests = 1 WHERE id = :id AND ${ZERO_COUNTER}`, {
        id: row.id,
      }),
  );
  // 3. Pedido de extensão pendente fora da vez de quem entrega: fecha o pedido.
  const OUT_OF_REACH = `c.extension_status = 'pending' AND NOT ${rn029Eligible('c')}`;
  const closedExtensions = await each<RowDataPacket>(
    `SELECT c.id FROM contracts c WHERE ${OUT_OF_REACH} LIMIT ${BATCH}`,
    {},
    (row) =>
      update(
        `UPDATE contracts c SET ${CLOSE_PENDING_EXTENSION('c')} WHERE c.id = :id AND ${OUT_OF_REACH}`,
        { id: row.id, now },
      ),
  );

  // 4. Pedido pendente sem hora de resposta: calcula no fuso do cliente.
  const respondBy = await each<RowDataPacket>(
    `SELECT c.id, c.extension_deadline_at, cu.timezone AS tz
       FROM contracts c JOIN users cu ON cu.id = c.client_id
      WHERE c.extension_status = 'pending' AND c.extension_respond_by IS NULL
      LIMIT ${BATCH}`,
    {},
    // Perto demais (ou passada) para decidir: expira na primeira rodada diurna do cliente.
    (row) =>
      update(
        `UPDATE contracts SET extension_respond_by = :v,
                extension_requests = GREATEST(extension_requests, 1)
          WHERE id = :id AND extension_respond_by IS NULL`,
        {
          id: row.id,
          v:
            extensionRespondBy({
              requestedAt: now,
              proposed: new Date(row.extension_deadline_at),
              zone: timezoneOf(row.tz),
              hours: extensionHours,
            }) ?? floorSecond(now),
        },
      ),
  );

  // 5. Aviso de atraso dado sem o fim da carência: aviso + carência, no fuso de quem entrega.
  const graceEnds = await each<RowDataPacket>(
    `SELECT c.id, c.overdue_notified_at, fu.timezone AS tz
       FROM contracts c JOIN users fu ON fu.id = c.freelancer_id
      WHERE c.status IN ('accepted', 'in_progress')
        AND c.overdue_notified_at IS NOT NULL AND c.grace_ends_at IS NULL
      LIMIT ${BATCH}`,
    {},
    (row) =>
      update(`UPDATE contracts SET grace_ends_at = :v WHERE id = :id AND grace_ends_at IS NULL`, {
        id: row.id,
        v: graceEndFrom(new Date(row.overdue_notified_at), graceHours, timezoneOf(row.tz)),
      }),
  );

  // 6. Proposta sem validade: criação + horas vigentes, nunca depois do prazo da contratação.
  const proposalExpiry = await each<RowDataPacket>(
    `SELECT c.id, c.created_at, c.deadline_at, fu.timezone AS tz
       FROM contracts c JOIN users fu ON fu.id = c.freelancer_id
      WHERE c.status = 'pending' AND c.barter_agreement_id IS NULL
        AND c.proposal_expires_at IS NULL
      LIMIT ${BATCH}`,
    {},
    (row) => {
      const zone = timezoneOf(row.tz);
      let v = humanize(new Date(new Date(row.created_at).getTime() + expiryHours * H), zone);
      if (row.deadline_at) {
        const last = lastHumanAtOrBefore(new Date(row.deadline_at), zone);
        if (last.getTime() < v.getTime()) v = last;
      }
      return update(
        `UPDATE contracts SET proposal_expires_at = :v WHERE id = :id AND proposal_expires_at IS NULL`,
        { id: row.id, v: floorSecond(v) },
      );
    },
  );

  // Não antecipar um direito legado a partir da configuração atual de aprovação tácita.
  const deliveryRules = await repairDeliveryRules();

  // 7. Entrega única sem a hora da aprovação tácita: última entrega + dias da tácita.
  const approvalDue = await each<RowDataPacket>(
    `SELECT c.id, c.delivery_dispute_opens_at, cu.timezone AS tz,
            (SELECT MAX(h.created_at) FROM contract_status_history h
              WHERE h.contract_id = c.id AND h.new_status = 'delivered') AS delivered_at
       FROM contracts c JOIN users cu ON cu.id = c.client_id
      WHERE c.status = 'delivered' AND c.approval_due_at IS NULL
        AND ${singleSnapshotReady('c')}
      LIMIT ${BATCH}`,
    {},
    (row) => {
      const from = row.delivered_at ? new Date(row.delivered_at) : now;
      return update(
        `UPDATE contracts SET approval_due_at = :v WHERE id = :id AND status = 'delivered' AND approval_due_at IS NULL
           AND ${singleSnapshotReady('contracts')}`,
        {
          id: row.id,
          v: repairedApprovalDue(
            from,
            tacitDays,
            timezoneOf(row.tz),
            row.delivery_dispute_opens_at,
          ),
        },
      );
    },
  );

  // 8. Marco entregue sem a hora da aprovação tácita: entrega do marco + dias, em transação.
  const milestoneApprovalDue = await each<RowDataPacket>(
    `SELECT m.id, m.contract_id, m.delivered_at, cu.timezone AS tz
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
       JOIN users cu ON cu.id = c.client_id
      WHERE m.status = 'delivered' AND m.approval_due_at IS NULL
        AND ${milestoneSnapshotReady('m', 'c')}
      LIMIT ${BATCH}`,
    {},
    async (row) => {
      try {
        return await inTransaction(async (conn) => {
          // Evita UPDATE JOIN (ordem de travas) e SELECT da própria tabela no UPDATE (1093).
          const [contracts] = await conn.query<RowDataPacket[]>(
            `SELECT id FROM contracts WHERE id = :id FOR UPDATE`,
            { id: row.contract_id },
          );
          if (!contracts.length) return false;
          const [milestones] = await conn.query<RowDataPacket[]>(
            `SELECT id, status, delivered_at, approval_due_at, dispute_opens_at
               FROM contract_milestones WHERE id = :id AND contract_id = :contractId FOR UPDATE`,
            { id: row.id, contractId: row.contract_id },
          );
          const milestone = milestones[0];
          if (!milestone || milestone.status !== 'delivered' || milestone.approval_due_at)
            return false;
          if (!milestone.dispute_opens_at) {
            if (milestone.delivered_at) return false;
            const [orphans] = await conn.query<RowDataPacket[]>(
              `SELECT c.id FROM contracts c WHERE c.id = :id AND ${noDeliveryEvidence('c')}`,
              { id: row.contract_id },
            );
            if (!orphans.length) return false;
          }
          const from = milestone.delivered_at ? new Date(milestone.delivered_at) : now;
          const [updated] = await conn.query<ResultSetHeader>(
            `UPDATE contract_milestones SET approval_due_at = :v
              WHERE id = :id AND contract_id = :contractId AND status = 'delivered'
                AND approval_due_at IS NULL
                AND (dispute_opens_at IS NOT NULL OR delivered_at IS NULL)`,
            {
              id: row.id,
              contractId: row.contract_id,
              v: repairedApprovalDue(
                from,
                tacitDays,
                timezoneOf(row.tz),
                milestone.dispute_opens_at,
              ),
            },
          );
          return updated.affectedRows > 0;
        });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (
          code === 'ER_LOCK_DEADLOCK' ||
          code === 'ER_LOCK_WAIT_TIMEOUT' ||
          code === 'ER_DUP_ENTRY'
        ) {
          logger.warn(
            { code, id: row.id },
            'reparo dos prazos: marco adiado para a próxima rodada',
          );
          return false;
        }
        throw err;
      }
    },
  );

  // 9. Contratação em revisão sem a hora do pedido (ADR 58), ou com uma hora anterior à última
  // entrega: sobra de outro ciclo, quando a versão anterior registrou a revisão sem gravar a hora.
  // Recebe a última entrada 'revision_requested' do histórico (ou agora), nunca antes da última
  // entrega: assim a linha consertada não volta a parecer velha. O aviso de revisão parada conta
  // 7 dias a partir dela.
  const lastDelivery = (alias: string): string =>
    `(SELECT MAX(d.created_at) FROM deliveries d WHERE d.contract_id = ${alias}.id)`;
  // Trecho SQL: revisão sem hora do pedido, ou com hora anterior à última entrega.
  const staleContract = (alias: string): string =>
    `(${alias}.revision_requested_at IS NULL OR ${alias}.revision_requested_at < ${lastDelivery(alias)})`;
  const revisionRequested = await each<RowDataPacket>(
    `SELECT c.id, ${lastDelivery('c')} AS delivered_at,
            (SELECT MAX(h.created_at) FROM contract_status_history h
              WHERE h.contract_id = c.id AND h.new_status = 'revision_requested') AS requested_at
       FROM contracts c
      WHERE c.status = 'revision_requested' AND ${staleContract('c')}
      LIMIT ${BATCH}`,
    {},
    (row) =>
      update(
        `UPDATE contracts SET revision_requested_at = :v
          WHERE id = :id AND status = 'revision_requested' AND ${staleContract('contracts')}`,
        { id: row.id, v: floorSecond(latest(row.requested_at, row.delivered_at, now)) },
      ),
  );

  // 10. Marco em revisão sem a hora do pedido, ou com uma anterior à última entrega dele. A linha do
  // tempo guarda o pedido como nota ("Revisão pedida no marco «título»"): vale a mais recente, se
  // o título é único na contratação (comparação por prefixo, sem LIKE: título com % ou _); senão,
  // agora, e o aviso sai 7 dias depois do deploy. Nunca antes da entrega.
  const staleMilestone = (alias: string): string =>
    `(${alias}.revision_requested_at IS NULL OR ${alias}.revision_requested_at < ${alias}.delivered_at)`;
  const milestoneRevisionRequested = await each<RowDataPacket>(
    `SELECT m.id, m.delivered_at,
            (SELECT MAX(h.created_at) FROM contract_status_history h
              WHERE h.contract_id = m.contract_id
                AND (h.note = CONCAT('Revisão pedida no marco «', m.title, '»')
                     OR LEFT(h.note, CHAR_LENGTH(CONCAT('Revisão pedida no marco «', m.title, '»:')))
                        = CONCAT('Revisão pedida no marco «', m.title, '»:'))
                AND (SELECT COUNT(*) FROM contract_milestones m2
                      WHERE m2.contract_id = m.contract_id AND m2.title = m.title) = 1) AS requested_at
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
      WHERE m.status = 'funded' AND m.delivered_at IS NOT NULL AND ${staleMilestone('m')}
        AND c.status IN ('accepted', 'in_progress')
      LIMIT ${BATCH}`,
    {},
    (row) =>
      update(
        `UPDATE contract_milestones SET revision_requested_at = :v
          WHERE id = :id AND status = 'funded' AND delivered_at IS NOT NULL
            AND ${staleMilestone('contract_milestones')}`,
        { id: row.id, v: floorSecond(latest(row.requested_at ?? now, row.delivered_at, now)) },
      ),
  );

  // Por fim, a oferta 1 que faltava e as ofertas abertas de contratações já fechadas (ADR 61).
  const offerRules = await repairOfferRules(now);
  return {
    ...deliveryRules,
    ...offerRules,
    graceWithoutNotice,
    requestCounters,
    closedExtensions,
    respondBy,
    graceEnds,
    proposalExpiry,
    approvalDue,
    milestoneApprovalDue,
    revisionRequested,
    milestoneRevisionRequested,
  };
}
