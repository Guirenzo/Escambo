import type { Request, Response } from 'express';
import { logger } from '../../config/logger';
import { HttpError } from '../../utils/http-error';
import { auditService } from '../audit/audit.service';
import { deletionRequestSchema, exportIdParamSchema, recordConsentSchema } from './lgpd.schema';
import { lgpdService } from './lgpd.service';

// Pega da requisição o IP e o navegador (user-agent), gravados no consentimento e na auditoria.
const ctx = (req: Request) => ({
  ip: req.ip ?? null,
  userAgent: req.headers['user-agent'] ?? null,
});

// POST /api/lgpd/consents: valida o corpo (tipo, versão, aceitou), grava o consentimento do
// usuário logado, registra na auditoria e devolve 201 com o consentimento.
export async function recordConsent(req: Request, res: Response): Promise<void> {
  const input = recordConsentSchema.parse(req.body);
  const consent = await lgpdService.recordConsent(req.user!.uid, input, ctx(req));
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_consent',
    entityType: 'consent',
    newValue: { type: input.type, version: input.version, accepted: input.accepted },
    ...ctx(req),
  });
  res.status(201).json(consent);
}

// GET /api/lgpd/consents: devolve o histórico de consentimentos do usuário logado.
export async function getConsents(req: Request, res: Response): Promise<void> {
  res.json(await lgpdService.getConsents(req.user!.uid));
}

// POST /api/lgpd/deletion-requests: abre o pedido de exclusão da conta (motivo opcional),
// registra na auditoria e devolve 201 com o pedido. Quem decide depois é o admin.
export async function requestDeletion(req: Request, res: Response): Promise<void> {
  const { reason } = deletionRequestSchema.parse(req.body);
  const request = await lgpdService.requestDeletion(req.user!.uid, reason ?? null);
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_deletion_requested',
    entityType: 'data_deletion_request',
    entityId: request.id,
    ...ctx(req),
  });
  res.status(201).json(request);
}

// GET /api/lgpd/deletion-requests: lista os pedidos de exclusão do usuário logado.
export async function getDeletionRequests(req: Request, res: Response): Promise<void> {
  res.json(await lgpdService.getDeletionRequests(req.user!.uid));
}

// POST /api/lgpd/export-requests: gera na hora a cópia dos dados do usuário (portabilidade),
// registra na auditoria e devolve 201 com o pedido (pronto ou com falha).
export async function requestExport(req: Request, res: Response): Promise<void> {
  const request = await lgpdService.requestExport(req.user!.uid);
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_export_requested',
    entityType: 'data_export_request',
    entityId: request.id,
    newValue: { status: request.status },
    ...ctx(req),
  });
  res.status(201).json(request);
}

// GET /api/lgpd/export-requests: lista as cópias de dados pedidas pelo usuário logado.
export async function getExportRequests(req: Request, res: Response): Promise<void> {
  res.json(await lgpdService.getExportRequests(req.user!.uid));
}

/** GET /api/lgpd/export-requests/:id/download — o arquivo JSON, só para o titular. */
export async function downloadExport(req: Request, res: Response): Promise<void> {
  const { id } = exportIdParamSchema.parse(req.params);
  const { stream, fileName } = await lgpdService.openExport(id, req.user!.uid);
  void auditService.log({
    userId: req.user!.uid,
    action: 'lgpd_export_downloaded',
    entityType: 'data_export_request',
    entityId: id,
    ...ctx(req),
  });
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-store');
  await new Promise<void>((resolve, reject) => {
    // O arquivo pode sumir entre a checagem e a abertura (o job de expiração apaga em paralelo) ou
    // falhar na leitura. Sem este listener, o 'error' do stream derrubaria a API inteira.
    stream.once('error', (err: NodeJS.ErrnoException) => {
      if (!res.headersSent) {
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Disposition');
        reject(
          err.code === 'ENOENT'
            ? new HttpError(410, 'Exportação expirada; solicite uma nova', 'export_expired')
            : err,
        );
        return;
      }
      // Parte do arquivo já saiu: corta a conexão para o download não parecer completo.
      logger.warn({ err, exportId: id }, 'download da exportação interrompido');
      res.destroy();
      resolve();
    });
    // Quem baixa pode desistir no meio: o arquivo é fechado junto com a resposta.
    res.once('close', () => {
      stream.destroy();
      resolve();
    });
    stream.pipe(res);
  });
}
