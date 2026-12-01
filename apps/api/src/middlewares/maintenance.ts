import type { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { settingsService } from '../modules/settings/settings.service';
import { HttpError } from '../utils/http-error';
import type { AuthPayload } from './authenticate';

/**
 * Modo de manutenção (ADR 33): com platform_settings.maintenance_mode ligado, a API responde
 * 503 para quem não é admin. Continuam abertos: health (orquestrador), auth (o admin precisa
 * entrar), parâmetros públicos (o app descobre que está em manutenção) e o painel admin (para
 * desligar). Admin autenticado passa em qualquer rota — é quem está arrumando a casa.
 */
const OPEN_PATHS = [/^\/health(\/|$)/, /^\/auth\//, /^\/settings\/public$/, /^\/admin(\/|$)/];
export const RETRY_AFTER_SECONDS = 120;

// Lê o token Bearer do cabeçalho Authorization e confere a assinatura com o JWT_SECRET.
// Devolve true só se o token é válido e o papel é admin; sem token ou token inválido, false.
function isAdmin(req: Request): boolean {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  try {
    return (jwt.verify(header.slice(7), env.JWT_SECRET) as AuthPayload).role === 'admin';
  } catch {
    return false;
  }
}

const brasiliaTime = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  hour: '2-digit',
  minute: '2-digit',
});

// Middleware de manutenção, ligado no app.ts depois do rate limit e antes do router de /api.
// Manutenção desligada, rota aberta ou admin: segue com next(). Senão, passa um HttpError 503
// 'maintenance' ao errorHandler, com Retry-After e, se houver previsão, a hora da volta.
export const maintenanceGate: RequestHandler = (req, res, next) => {
  settingsService
    .maintenanceMode()
    .then(async (on) => {
      if (!on || OPEN_PATHS.some((re) => re.test(req.path)) || isAdmin(req)) return next();
      // Com previsão de volta (RNF-010), o Retry-After e a mensagem dizem quando; previsão que já
      // passou (a manutenção atrasou) volta ao padrão, em vez de mandar tentar no passado.
      const returnAt = await settingsService.maintenanceReturnAt();
      const left = returnAt ? Math.ceil((returnAt.getTime() - Date.now()) / 1000) : 0;
      res.setHeader('Retry-After', String(left > 0 ? Math.max(left, 30) : RETRY_AFTER_SECONDS));
      const message =
        left > 0
          ? `Estamos em manutenção. Previsão de volta: ${brasiliaTime.format(returnAt!)} (horário de Brasília).`
          : 'Estamos em manutenção. Voltamos em instantes.';
      next(
        new HttpError(
          503,
          message,
          'maintenance',
          left > 0 ? { returnAt: returnAt!.toISOString() } : undefined,
        ),
      );
    })
    .catch(next);
};
