import type { Request, Response } from 'express';
import { optionalUserId } from '../../middlewares/authenticate';
import {
  createServiceSchema,
  listServicesSchema,
  serviceIdSchema,
  updateServiceSchema,
} from './services.schema';
import { servicesService } from './services.service';

// POST /api/services: valida o corpo, cria o serviço do usuário logado e responde 201.
export async function createService(req: Request, res: Response): Promise<void> {
  const input = createServiceSchema.parse(req.body);
  const service = await servicesService.create(req.user!.uid, input);
  res.status(201).json(service);
}

// GET /api/services (pública): valida os filtros da query e devolve a lista paginada.
export async function listServices(req: Request, res: Response): Promise<void> {
  const query = listServicesSchema.parse(req.query);
  res.json(await servicesService.list(query));
}

// GET /api/services/mine: os serviços do usuário logado.
export async function listMyServices(req: Request, res: Response): Promise<void> {
  res.json(await servicesService.listMine(req.user!.uid));
}

// GET /api/services/:id (pública): o detalhe de um serviço.
export async function getService(req: Request, res: Response): Promise<void> {
  const { id } = serviceIdSchema.parse(req.params);
  // Rota pública: o token, se veio, só diz se quem abre é o dono (que não conta visualização).
  res.json(await servicesService.getById(id, { userId: optionalUserId(req), ip: req.ip }));
}

// PATCH /api/services/:id: valida o corpo e edita o serviço do dono; devolve o serviço atualizado.
export async function updateService(req: Request, res: Response): Promise<void> {
  const { id } = serviceIdSchema.parse(req.params);
  const input = updateServiceSchema.parse(req.body);
  res.json(await servicesService.update(id, req.user!.uid, input));
}

// DELETE /api/services/:id: remove o serviço do dono e responde 204.
export async function deleteService(req: Request, res: Response): Promise<void> {
  const { id } = serviceIdSchema.parse(req.params);
  await servicesService.remove(id, req.user!.uid);
  res.status(204).send();
}
