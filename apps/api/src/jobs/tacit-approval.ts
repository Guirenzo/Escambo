import { logger } from '../config/logger';
import { contractsRepository } from '../modules/contracts/contracts.repository';
import { contractsService } from '../modules/contracts/contracts.service';
import { milestonesRepository } from '../modules/contracts/milestones.repository';
import { clock } from '../utils/clock';
import { dayZones } from '../utils/human-hours';

/**
 * Aprovação tácita (RN-024, ADR 57): entrega sem resposta do cliente até a hora gravada na
 * entrega (`tacit_approval_days` corridos depois, nunca de noite no fuso dele) é aprovada
 * automaticamente, liberando o escrow. Só age sobre clientes num fuso em que é dia. Cada contrato
 * é tratado isoladamente: uma falha não bloqueia os demais. As duas partes são avisadas (ADR 58); os
 * marcos vencidos da mesma contratação viram um aviso só para cada parte.
 */

export { DEFAULT_TACIT_APPROVAL_DAYS } from '../modules/contracts/deadline-grace';

export interface TacitApprovalResult {
  /** Fusos em que era dia na rodada; vazio = nada foi feito. */
  zones: string[];
  approved: number[];
  failed: number[];
  /** Marcos aprovados tacitamente (escrow por marcos). */
  milestones: number[];
}

// Job da aprovação tácita (scheduler). Aprova as entregas e os marcos vencidos nos fusos em que é
// dia. Devolve os fusos, os contratos e marcos aprovados e os contratos com falha.
export async function runTacitApproval(now: Date = clock.now()): Promise<TacitApprovalResult> {
  const zones = dayZones(now);
  const result: TacitApprovalResult = { zones, approved: [], failed: [], milestones: [] };
  if (zones.length === 0) return result;

  // 1. Contratações com entrega única vencida: aprova uma a uma.
  for (const contract of await contractsRepository.findApprovalDue(now, zones)) {
    try {
      await contractsService.approveTacitly(contract.id, now);
      result.approved.push(contract.id);
      logger.info({ contractId: contract.id }, 'aprovação tácita aplicada');
    } catch (err) {
      result.failed.push(contract.id);
      logger.warn({ err, contractId: contract.id }, 'aprovação tácita falhou');
    }
  }
  // Agrupados por contratação, na ordem de vencimento (a consulta já vem ordenada).
  const byContract = new Map<
    number,
    Awaited<ReturnType<typeof milestonesRepository.findApprovalDue>>
  >();
  for (const m of await milestonesRepository.findApprovalDue(now, zones)) {
    const list = byContract.get(m.contract_id) ?? [];
    list.push(m);
    byContract.set(m.contract_id, list);
  }
  // 2. Marcos vencidos: aprova o grupo de cada contratação de uma vez.
  for (const [contractId, due] of byContract) {
    try {
      const r = await contractsService.approveMilestonesTacitly(contractId, due, now);
      result.milestones.push(...r.approved);
      if (r.failed.length > 0) result.failed.push(contractId);
    } catch (err) {
      result.failed.push(contractId);
      logger.warn({ err, contractId }, 'aprovação tácita dos marcos falhou');
    }
  }
  return result;
}
