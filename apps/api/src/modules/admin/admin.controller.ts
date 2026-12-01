import type { Request, Response } from 'express';
import { runPurgeAttachments } from '../../jobs/purge-attachments';
import { auditService } from '../audit/audit.service';
import { storageReport } from '../messaging/attachments.purge';
import { settingKeyParamSchema, updateSettingSchema } from '../settings/settings.schema';
import { settingsService } from '../settings/settings.service';
import { lgpdService } from '../lgpd/lgpd.service';
import { mailService } from '../mail/mail.service';
import { withdrawalService } from '../withdrawal/withdrawal.service';
import {
  accountLookupQuerySchema,
  adminDeletionsQuerySchema,
  adminEmailsQuerySchema,
  adminWithdrawalsQuerySchema,
  completeWithdrawalSchema,
  deletionIdParamSchema,
  disputeIdParamSchema,
  failWithdrawalSchema,
  rejectDeletionSchema,
  resetMfaSchema,
  resolveDisputeSchema,
  userUlidSchema,
  withdrawalIdParamSchema,
} from './admin.schema';
import { adminService } from './admin.service';
import { adminFacade } from './admin.facade';
import { financeQuerySchema } from './finance.schema';
import { financeService } from './finance.service';
import { usageService } from './usage.service';

// Pega o IP e o navegador (user-agent) do pedido, para gravar junto em cada registro de auditoria.
const audit = (req: Request) => ({
  ip: req.ip ?? null,
  userAgent: req.headers['user-agent'] ?? null,
});

/** GET /admin/metrics — números do painel: usuários, contratações, disputas, saques e suporte. */
export async function getMetrics(_req: Request, res: Response): Promise<void> {
  res.json(await adminService.getMetrics());
}

/** GET /admin/finance — receita, depósitos, saques, reembolsos e GMV por período. */
export async function getFinance(req: Request, res: Response): Promise<void> {
  res.json(await financeService.report(financeQuerySchema.parse(req.query)));
}

/** GET /admin/usage — cadastros, contratações e usuários ativos por período (snapshots + agora). */
export async function getUsage(req: Request, res: Response): Promise<void> {
  res.json(await usageService.report(financeQuerySchema.parse(req.query)));
}

/** GET /admin/finance/export.csv — ledger de R$ do período (registrado como ação do admin). */
export async function exportFinanceCsv(req: Request, res: Response): Promise<void> {
  const q = financeQuerySchema.parse(req.query);
  const { fileName, csv } = await financeService.exportCsv(q);
  await adminFacade.recordAction(
    req.user!.uid,
    'finance_exported',
    'finance',
    null,
    `${q.from ?? 'padrão'} → ${q.to ?? 'hoje'}`,
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(csv);
}

/** GET /admin/disputes — disputas ainda não resolvidas, que esperam a mediação do admin. */
export async function listOpenDisputes(_req: Request, res: Response): Promise<void> {
  res.json(await adminService.listOpenDisputes());
}

/**
 * POST /admin/disputes/:id/resolve — aplica a decisão (devolver, liberar ou dividir o valor),
 * grava na auditoria sem esperar e devolve a disputa atualizada.
 */
export async function resolveDispute(req: Request, res: Response): Promise<void> {
  const { id } = disputeIdParamSchema.parse(req.params);
  const input = resolveDisputeSchema.parse(req.body);
  const dispute = await adminService.resolveDispute(req.user!.uid, id, input);
  void auditService.log({
    userId: req.user!.uid,
    action: 'dispute_resolved',
    entityType: 'dispute',
    entityId: id,
    newValue: { resolution: input.resolution, refundPercentage: input.refundPercentage ?? null },
    ...audit(req),
  });
  res.json(dispute);
}

// Base comum de suspender, banir e reativar: lê o ulid da URL, chama o service, grava na
// auditoria e responde 204 (sem corpo).
async function moderate(
  req: Request,
  res: Response,
  action: 'suspend' | 'ban' | 'reactivate',
): Promise<void> {
  const { ulid } = userUlidSchema.parse(req.params);
  await adminService.moderateUser(req.user!.uid, ulid, action);
  void auditService.log({
    userId: req.user!.uid,
    action: `user_${action}`,
    entityType: 'user',
    newValue: { ulid },
    ...audit(req),
  });
  res.status(204).send();
}

// ---------- Atendimento: conta e verificação em duas etapas (ADR 66) ----------

/** GET /admin/users/lookup?email= — a conta pelo e-mail, com a situação da 2FA. */
export async function lookupUser(req: Request, res: Response): Promise<void> {
  const { email } = accountLookupQuerySchema.parse(req.query);
  res.json(await adminService.lookupAccount(email));
}

/** POST /admin/users/:ulid/mfa/reset — desativa a 2FA de quem perdeu o acesso (motivo obrigatório). */
export async function resetUserMfa(req: Request, res: Response): Promise<void> {
  const { ulid } = userUlidSchema.parse(req.params);
  const { reason } = resetMfaSchema.parse(req.body ?? {});
  const { sessionsRevoked } = await adminService.resetMfa(req.user!.uid, ulid, reason);
  void auditService.log({
    userId: req.user!.uid,
    action: 'mfa_reset_by_admin',
    entityType: 'user',
    newValue: { ulid, sessionsRevoked },
    ...audit(req),
  });
  res.status(204).send();
}

/** POST /admin/users/:ulid/cpf/reset — apaga o CPF para o titular corrigir (motivo obrigatório). */
export async function resetUserCpf(req: Request, res: Response): Promise<void> {
  const { ulid } = userUlidSchema.parse(req.params);
  const { reason } = resetMfaSchema.parse(req.body ?? {});
  await adminService.resetCpf(req.user!.uid, ulid, reason);
  void auditService.log({
    userId: req.user!.uid,
    action: 'cpf_reset_by_admin',
    entityType: 'user',
    newValue: { ulid },
    ...audit(req),
  });
  res.status(204).send();
}

// ---------- Saques (processamento manual pelo admin) ----------

/** GET /admin/withdrawals?status= — saques filtrados pela situação (padrão: os em aberto). */
export async function listWithdrawals(req: Request, res: Response): Promise<void> {
  const { status } = adminWithdrawalsQuerySchema.parse(req.query);
  res.json(await withdrawalService.listForAdmin(status));
}

/** POST /admin/withdrawals/:id/process — o admin assume o pagamento (requested → processing). */
export async function processWithdrawal(req: Request, res: Response): Promise<void> {
  const { id } = withdrawalIdParamSchema.parse(req.params);
  const w = await withdrawalService.process(req.user!.uid, id);
  void auditService.log({
    userId: req.user!.uid,
    action: 'withdrawal_processing',
    entityType: 'withdrawal',
    entityId: id,
    ...audit(req),
  });
  res.json(w);
}

/** POST /admin/withdrawals/:id/complete — saque pago (a referência do banco é opcional). */
export async function completeWithdrawal(req: Request, res: Response): Promise<void> {
  const { id } = withdrawalIdParamSchema.parse(req.params);
  const input = completeWithdrawalSchema.parse(req.body ?? {});
  const w = await withdrawalService.complete(req.user!.uid, id, input.gatewayRef ?? null);
  void auditService.log({
    userId: req.user!.uid,
    action: 'withdrawal_completed',
    entityType: 'withdrawal',
    entityId: id,
    newValue: { gatewayRef: input.gatewayRef ?? null },
    ...audit(req),
  });
  res.json(w);
}

/** POST /admin/withdrawals/:id/fail — não deu para pagar; o valor volta à carteira do titular. */
export async function failWithdrawal(req: Request, res: Response): Promise<void> {
  const { id } = withdrawalIdParamSchema.parse(req.params);
  const input = failWithdrawalSchema.parse(req.body ?? {});
  const w = await withdrawalService.fail(req.user!.uid, id, input.reason ?? null);
  void auditService.log({
    userId: req.user!.uid,
    action: 'withdrawal_failed',
    entityType: 'withdrawal',
    entityId: id,
    newValue: { reason: input.reason ?? null },
    ...audit(req),
  });
  res.json(w);
}

/** Caixa de saída de e-mails (no provedor simulado é a própria entrega). */
export async function listEmails(req: Request, res: Response): Promise<void> {
  const { limit, userId } = adminEmailsQuerySchema.parse(req.query);
  res.json(await mailService.listRecent(limit, userId ?? null));
}

// ---------- LGPD: pedidos de exclusão de conta ----------

/** GET /admin/deletion-requests?status= — pedidos de exclusão (padrão: os ainda pendentes). */
export async function listDeletionRequests(req: Request, res: Response): Promise<void> {
  const { status } = adminDeletionsQuerySchema.parse(req.query);
  res.json(await lgpdService.listDeletionRequestsForAdmin(status));
}

/** POST /admin/deletion-requests/:id/complete — conclui o pedido: a conta é anonimizada. */
export async function completeDeletionRequest(req: Request, res: Response): Promise<void> {
  const { id } = deletionIdParamSchema.parse(req.params);
  const r = await lgpdService.completeDeletion(req.user!.uid, id);
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_deletion_completed',
    entityType: 'data_deletion_request',
    entityId: id,
    ...audit(req),
  });
  res.json(r);
}

/** POST /admin/deletion-requests/:id/reject — recusa o pedido; a nota é obrigatória. */
export async function rejectDeletionRequest(req: Request, res: Response): Promise<void> {
  const { id } = deletionIdParamSchema.parse(req.params);
  const { note } = rejectDeletionSchema.parse(req.body ?? {});
  const r = await lgpdService.rejectDeletion(req.user!.uid, id, note);
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_deletion_rejected',
    entityType: 'data_deletion_request',
    entityId: id,
    newValue: { note },
    ...audit(req),
  });
  res.json(r);
}

/** POST /admin/users/:ulid/suspend — suspende a conta (as sessões abertas continuam). */
export const suspendUser = (req: Request, res: Response) => moderate(req, res, 'suspend');
/** POST /admin/users/:ulid/ban — bane a conta, encerra as sessões e desconecta o usuário. */
export const banUser = (req: Request, res: Response) => moderate(req, res, 'ban');
/** POST /admin/users/:ulid/reactivate — volta a conta suspensa ou banida para ativa. */
export const reactivateUser = (req: Request, res: Response) => moderate(req, res, 'reactivate');

/** GET /api/admin/storage — uso do volume (anexos do chat, cópias LGPD) e último expurgo. */
export async function getStorage(_req: Request, res: Response): Promise<void> {
  res.json(await storageReport());
}

/** POST /api/admin/storage/purge — roda o expurgo agora (ignora a hora e a trava diária). */
export async function purgeStorage(req: Request, res: Response): Promise<void> {
  const result = await runPurgeAttachments({ force: true, trigger: 'admin' });
  await auditService.log({
    userId: req.user!.uid,
    action: 'attachments_purged',
    entityType: 'storage',
    newValue: result,
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  res.json(result);
}

/** GET /api/admin/settings — parâmetros editáveis, valor atual, limites e último autor. */
export async function getSettings(_req: Request, res: Response): Promise<void> {
  res.json(await settingsService.listForAdmin());
}

/** PUT /api/admin/settings/:key — muda um parâmetro (auditado; efeito imediato). */
export async function updateSetting(req: Request, res: Response): Promise<void> {
  const { key } = settingKeyParamSchema.parse(req.params);
  const { value } = updateSettingSchema.parse(req.body);
  const before = (await settingsService.listForAdmin()).find((s) => s.key === key)?.value ?? null;
  const item = await settingsService.update(key, value, req.user!.uid);
  await auditService.log({
    userId: req.user!.uid,
    action: 'setting_updated',
    entityType: 'platform_setting',
    oldValue: { key, value: before },
    newValue: { key, value: item.value },
    ip: req.ip,
    userAgent: req.get('user-agent'),
  });
  res.json(item);
}
