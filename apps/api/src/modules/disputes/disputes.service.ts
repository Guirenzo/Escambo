import { ulid } from 'ulid';
import type { Dispute, DisputeReason, DisputeResolution, DisputeStatus } from '@escambo/types';
import { HttpError } from '../../utils/http-error';
import { formatDue } from '../../utils/timezone';
import { contractsFacade } from '../contracts/contracts.facade';
import { notificationsService } from '../notifications/notifications.service';
import { disputesRepository, type DisputeRow } from './disputes.repository';
import type { OpenDisputeInput } from './disputes.schema';

// Converte a linha do banco (snake_case) no objeto Dispute que a API devolve.
export function toDispute(r: DisputeRow): Dispute {
  return {
    id: r.id,
    ulid: r.ulid,
    contractId: r.contract_id,
    openedBy: r.opened_by,
    reason: r.reason as DisputeReason,
    description: r.description,
    status: r.status as DisputeStatus,
    resolution: r.resolution as DisputeResolution | null,
    refundPercentage: r.refund_percentage,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export const disputesService = {
  // Abre a disputa manual (RN-062) a pedido de uma das partes. Cedo demais ou status que não
  // permite: 409. Avisa a outra parte e devolve a disputa criada.
  async open(userId: number, input: OpenDisputeInput): Promise<Dispute> {
    // 1. A contratação existe e quem pede é cliente ou freelancer dela.
    const contract = await contractsFacade.findById(input.contractId);
    if (!contract) throw new HttpError(404, 'Contratação não encontrada', 'contract_not_found');
    if (contract.client_id !== userId && contract.freelancer_id !== userId) {
      throw new HttpError(403, 'Você não participa desta contratação', 'forbidden');
    }
    // 2. O repository grava a disputa (ou recusa: too_early ou estado que não permite).
    const result = await disputesRepository.createManual(
      {
        ulid: ulid(),
        contractId: input.contractId,
        openedBy: userId,
        reason: input.reason,
        description: input.description,
      },
      'user',
    );
    if ('refused' in result && result.refused === 'too_early') {
      throw new HttpError(
        409,
        result.opensAt
          ? `A disputa abre a partir de ${formatDue(result.opensAt, result.requesterZone)}. Até lá, tente se acertar pelo chat.`
          : 'A disputa ainda não está disponível nesta contratação. Tente se acertar pelo chat.',
        'dispute_too_early',
        { opensAt: result.opensAt?.toISOString() ?? null },
      );
    }
    if ('refused' in result) {
      throw new HttpError(
        409,
        'A contratação não está em um estado que permite disputa',
        'not_disputable',
      );
    }
    const { id } = result;
    // A outra parte fica sabendo na hora; a mediação (admin) vê a disputa no painel.
    const other = contract.client_id === userId ? contract.freelancer_id : contract.client_id;
    void notificationsService.notify(other, {
      type: 'dispute_opened',
      title: 'Disputa aberta na contratação',
      body: 'A mediação do Escambo vai analisar e decidir sobre o valor em escrow.',
      data: { contractId: input.contractId, disputeId: id },
    });
    return toDispute((await disputesRepository.findById(id))!);
  },

  // As disputas das contratações em que o usuário é cliente ou freelancer.
  async listMine(userId: number): Promise<Dispute[]> {
    return (await disputesRepository.listForUser(userId)).map(toDispute);
  },

  // Uma disputa pelo id: 404 se não existe; 403 se o usuário não é parte da contratação.
  async getById(id: number, userId: number): Promise<Dispute> {
    const dispute = await disputesRepository.findById(id);
    if (!dispute) throw new HttpError(404, 'Disputa não encontrada', 'dispute_not_found');
    const contract = await contractsFacade.findById(dispute.contract_id);
    if (!contract || (contract.client_id !== userId && contract.freelancer_id !== userId)) {
      throw new HttpError(403, 'Você não participa desta disputa', 'forbidden');
    }
    return toDispute(dispute);
  },
};
