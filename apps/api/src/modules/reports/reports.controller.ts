import type { Request, Response } from 'express';
import { auditService } from '../audit/audit.service';
import { createReportSchema } from './reports.schema';
import { reportsService } from './reports.service';

// POST /api/reports: valida a denúncia, registra, grava 'content_reported' na auditoria (sem
// esperar) e responde 201 com a denúncia.
export async function createReport(req: Request, res: Response): Promise<void> {
  const input = createReportSchema.parse(req.body);
  const report = await reportsService.create(req.user!.uid, input);
  void auditService.log({
    userId: req.user!.uid,
    action: 'content_reported',
    entityType: input.targetType,
    entityId: input.targetId,
    newValue: { reason: input.reason },
    ip: req.ip ?? null,
    userAgent: req.headers['user-agent'] ?? null,
  });
  res.status(201).json(report);
}

// GET /api/reports: as denúncias feitas pelo usuário logado.
export async function listMyReports(req: Request, res: Response): Promise<void> {
  res.json(await reportsService.listMine(req.user!.uid));
}
