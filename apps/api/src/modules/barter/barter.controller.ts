import type { Request, Response } from 'express';
import { notificationsService } from '../notifications/notifications.service';
import { barterIdSchema, createBarterSchema, listBartersSchema } from './barter.schema';
import { barterService } from './barter.service';

// POST /api/barters: valida o corpo, cria a proposta de troca, avisa quem recebe e
// responde 201 com a troca.
export async function proposeBarter(req: Request, res: Response): Promise<void> {
  const input = createBarterSchema.parse(req.body);
  const barter = await barterService.propose(req.user!.uid, input);
  void notificationsService.notify(barter.receiverId, {
    type: 'barter_proposed',
    title: 'Nova proposta de troca de serviços',
    data: { barterId: barter.id },
  });
  res.status(201).json(barter);
}

// GET /api/barters: as trocas de quem está logado, paginadas (page e limit da query).
export async function listBarters(req: Request, res: Response): Promise<void> {
  const query = listBartersSchema.parse(req.query);
  res.json(await barterService.listMine(req.user!.uid, query));
}

// GET /api/barters/:id: o detalhe de uma troca (só para as duas partes).
export async function getBarter(req: Request, res: Response): Promise<void> {
  const { id } = barterIdSchema.parse(req.params);
  res.json(await barterService.getById(id, req.user!.uid));
}

// POST /api/barters/:id/accept: quem recebeu aceita, a troca gera as contratações e o
// proponente é avisado. Responde a troca atualizada.
export async function acceptBarter(req: Request, res: Response): Promise<void> {
  const { id } = barterIdSchema.parse(req.params);
  const barter = await barterService.accept(id, req.user!.uid);
  void notificationsService.notify(barter.proposerId, {
    type: 'barter_accepted',
    title: 'Sua troca foi aceita',
    data: { barterId: barter.id },
  });
  res.json(barter);
}

// POST /api/barters/:id/reject: quem recebeu recusa a proposta. Responde 204 (sem corpo).
export async function rejectBarter(req: Request, res: Response): Promise<void> {
  const { id } = barterIdSchema.parse(req.params);
  await barterService.reject(id, req.user!.uid);
  res.status(204).send();
}

// POST /api/barters/:id/cancel: uma das partes cancela a troca ainda proposta. Responde 204.
export async function cancelBarter(req: Request, res: Response): Promise<void> {
  const { id } = barterIdSchema.parse(req.params);
  await barterService.cancel(id, req.user!.uid);
  res.status(204).send();
}
