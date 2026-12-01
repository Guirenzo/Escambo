import type { Request, Response } from 'express';
import {
  createSavedSearchSchema,
  savedSearchIdSchema,
  updateSavedSearchSchema,
} from './saved-searches.schema';
import { savedSearchesService } from './saved-searches.service';

// POST /api/saved-searches: valida o corpo, salva a busca do usuário logado e responde 201.
export async function createSavedSearch(req: Request, res: Response): Promise<void> {
  const input = createSavedSearchSchema.parse(req.body);
  res.status(201).json(await savedSearchesService.create(req.user!.uid, input));
}

// GET /api/saved-searches: lista as buscas salvas do usuário logado.
export async function listSavedSearches(req: Request, res: Response): Promise<void> {
  res.json(await savedSearchesService.list(req.user!.uid));
}

/** PATCH /api/saved-searches/:id — renomeia e/ou liga/desliga o alerta. */
export async function updateSavedSearch(req: Request, res: Response): Promise<void> {
  const { id } = savedSearchIdSchema.parse(req.params);
  const input = updateSavedSearchSchema.parse(req.body);
  res.json(await savedSearchesService.update(id, req.user!.uid, input));
}

// DELETE /api/saved-searches/:id: apaga a busca do usuário logado e responde 204.
export async function removeSavedSearch(req: Request, res: Response): Promise<void> {
  const { id } = savedSearchIdSchema.parse(req.params);
  await savedSearchesService.remove(id, req.user!.uid);
  res.status(204).send();
}
