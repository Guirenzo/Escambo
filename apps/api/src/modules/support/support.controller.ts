import type { Request, Response } from 'express';
import {
  adminReplySupportSchema,
  closeSupportSchema,
  createSupportSchema,
  replySupportSchema,
  supportDetailSchema,
  supportIdSchema,
  supportListSchema,
  updateSupportSchema,
} from './support.schema';
import { supportService } from './support.service';

export const supportController = {
  // GET /api/support/tickets: chamados do usuário logado, paginados e com filtro de status.
  async list(req: Request, res: Response): Promise<void> {
    res.json(await supportService.list(req.user!.uid, supportListSchema.parse(req.query)));
  },
  // GET /api/admin/support/tickets: mesma lista, mas de todos os usuários (uid null).
  async adminList(req: Request, res: Response): Promise<void> {
    res.json(await supportService.list(null, supportListSchema.parse(req.query)));
  },
  // GET /api/support/tickets/:id: um chamado do usuário com as mensagens públicas.
  // beforeId (opcional) pede a página de mensagens mais antigas.
  async detail(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    const { beforeId } = supportDetailSchema.parse(req.query);
    res.json(await supportService.detail(id, req.user!.uid, beforeId));
  },
  // GET /api/admin/support/tickets/:id: qualquer chamado, incluindo as notas internas.
  async adminDetail(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    const { beforeId } = supportDetailSchema.parse(req.query);
    res.json(await supportService.detail(id, null, beforeId));
  },
  // POST /api/support/tickets: abre um chamado (categoria, assunto, descrição) e devolve 201.
  async create(req: Request, res: Response): Promise<void> {
    res
      .status(201)
      .json(await supportService.create(req.user!.uid, createSupportSchema.parse(req.body)));
  },
  // POST /api/support/tickets/:id/messages: o usuário responde no próprio chamado (201).
  async reply(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    res
      .status(201)
      .json(
        await supportService.reply(id, req.user!.uid, false, replySupportSchema.parse(req.body)),
      );
  },
  // POST /api/admin/support/tickets/:id/messages: o admin responde; pode ser nota interna
  // (internal) ou resposta que resolve o chamado (resolve).
  async adminReply(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    res
      .status(201)
      .json(
        await supportService.reply(
          id,
          req.user!.uid,
          true,
          adminReplySupportSchema.parse(req.body),
        ),
      );
  },
  // POST /api/support/tickets/:id/close: o próprio usuário encerra o chamado.
  async close(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    closeSupportSchema.parse(req.body);
    res.json(await supportService.close(id, req.user!.uid));
  },
  // PATCH /api/admin/support/tickets/:id: o admin muda a prioridade e/ou o estado do chamado.
  async update(req: Request, res: Response): Promise<void> {
    const { id } = supportIdSchema.parse(req.params);
    res.json(await supportService.update(id, req.user!.uid, updateSupportSchema.parse(req.body)));
  },
};
