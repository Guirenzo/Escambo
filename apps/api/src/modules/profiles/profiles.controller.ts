import type { Request, Response } from 'express';
import { optionalUserId } from '../../middlewares/authenticate';
import {
  portfolioIdSchema,
  portfolioItemSchema,
  portfolioOrderSchema,
  ulidParamSchema,
  upsertClientSchema,
  upsertCompanySchema,
  upsertFreelancerSchema,
  verifyCpfSchema,
} from './profiles.schema';
import { cpfService } from './cpf.service';
import { profilesService } from './profiles.service';

// Pega do pedido o IP e o navegador (user-agent), que vão para a auditoria junto da ação.
function context(req: Request) {
  return { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null };
}

// GET /profiles/me — os perfis do usuário logado: freelancer, cliente e empresa (null no que
// ele não tem).
export async function getMyProfiles(req: Request, res: Response): Promise<void> {
  res.json(await profilesService.getMine(req.user!.uid));
}

// PUT /profiles/freelancer — valida o corpo com o zod, cria ou atualiza o perfil de freelancer
// e devolve o perfil salvo.
export async function putFreelancerProfile(req: Request, res: Response): Promise<void> {
  const input = upsertFreelancerSchema.parse(req.body);
  res.json(await profilesService.upsertFreelancer(req.user!.uid, input));
}

// PUT /profiles/client — valida o corpo, cria ou atualiza o perfil de cliente e devolve o salvo.
export async function putClientProfile(req: Request, res: Response): Promise<void> {
  const input = upsertClientSchema.parse(req.body);
  res.json(await profilesService.upsertClient(req.user!.uid, input));
}

/** PUT /profiles/company — dados da empresa (RF-018), só de conta de empresa. */
export async function putCompanyProfile(req: Request, res: Response): Promise<void> {
  const input = upsertCompanySchema.parse(req.body);
  res.json(await profilesService.upsertCompany(req.user!.uid, req.user!.role, input, context(req)));
}

/** GET /profiles/company/:ulid — a página pública da empresa. */
export async function getPublicCompany(req: Request, res: Response): Promise<void> {
  const { ulid } = ulidParamSchema.parse(req.params);
  res.json(await profilesService.getPublicCompany(ulid));
}

// ---------- CPF do freelancer (RF-020) ----------

/** GET /profiles/me/cpf — se o servidor valida, se o saque pede, e o CPF só mascarado. */
export async function getMyCpf(req: Request, res: Response): Promise<void> {
  res.json(await cpfService.status(req.user!.uid));
}

/** PUT /profiles/me/cpf — valida e grava (uma vez: a correção é pelo atendimento). */
export async function putMyCpf(req: Request, res: Response): Promise<void> {
  const input = verifyCpfSchema.parse(req.body);
  res.json(await cpfService.verify(req.user!.uid, input, context(req)));
}

// ---------- Portfólio (meu) ----------

// GET /profiles/portfolio — os trabalhos do portfólio do usuário logado, na ordem que ele escolheu.
export async function getMyPortfolio(req: Request, res: Response): Promise<void> {
  res.json(await profilesService.listMyPortfolio(req.user!.uid));
}

// POST /profiles/portfolio — põe um trabalho novo no fim do portfólio; responde 201 com a lista.
export async function addPortfolioItem(req: Request, res: Response): Promise<void> {
  const input = portfolioItemSchema.parse(req.body);
  res.status(201).json(await profilesService.addPortfolioItem(req.user!.uid, input));
}

// PUT /profiles/portfolio/:id — edita um trabalho do próprio usuário e devolve a lista atualizada.
export async function updatePortfolioItem(req: Request, res: Response): Promise<void> {
  const { id } = portfolioIdSchema.parse(req.params);
  const input = portfolioItemSchema.parse(req.body);
  res.json(await profilesService.updatePortfolioItem(req.user!.uid, id, input));
}

// DELETE /profiles/portfolio/:id — apaga um trabalho do próprio usuário e devolve o que sobrou.
export async function removePortfolioItem(req: Request, res: Response): Promise<void> {
  const { id } = portfolioIdSchema.parse(req.params);
  res.json(await profilesService.removePortfolioItem(req.user!.uid, id));
}

/** PUT /profiles/portfolio/order — nova ordem, com os ids de todos os trabalhos (ADR 43). */
export async function reorderPortfolio(req: Request, res: Response): Promise<void> {
  const { ids } = portfolioOrderSchema.parse(req.body);
  res.json(await profilesService.reorderPortfolio(req.user!.uid, ids));
}

// GET /profiles/freelancer/:ulid — o perfil público de um freelancer; rota aberta, sem login.
export async function getPublicFreelancer(req: Request, res: Response): Promise<void> {
  const { ulid } = ulidParamSchema.parse(req.params);
  // Rota pública: o token, se veio, só diz se quem abre é o dono (que vê a localização exata).
  res.json(await profilesService.getPublicFreelancer(ulid, optionalUserId(req)));
}
