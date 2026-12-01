import type { ErrorEvent, EventHint } from '@sentry/node';
import { buildInfo } from './build-info';
import { env } from './env';
import { replaceEmails } from '../utils/text-scan';

/**
 * Rastreamento de erros (ADR 59). Sem SENTRY_DSN o pacote nem é carregado e nada sai da máquina.
 * Só vão ao Sentry as falhas do servidor: os erros que viram 500, as falhas de job e as que
 * derrubam o processo. Nenhum dado da pessoa vai junto (LGPD, como o redact do log): sem usuário,
 * cookies, cabeçalhos, corpos, query string, SQL, variáveis locais da pilha nem o rastro das
 * chamadas anteriores — só o tipo, a mensagem (sem e-mail e sem o texto do banco) e a pilha.
 */
type SentryModule = typeof import('@sentry/node');
let sentry: SentryModule | null = null;

/**
 * Última barreira antes do envio. A mensagem de erro do MySQL repete o valor que violou a regra
 * ("Duplicate entry 'fulano@x.com' for key…"): vai só o código. Qualquer outro e-mail no texto
 * vira "[email]", e o nome da máquina não vai.
 */
export function scrubEvent(event: ErrorEvent, hint: EventHint): ErrorEvent {
  const original = hint.originalException as { code?: unknown; sqlMessage?: unknown } | null;
  const dbCode =
    original != null && typeof original.sqlMessage === 'string' && typeof original.code === 'string'
      ? original.code
      : null;
  for (const ex of event.exception?.values ?? []) {
    if (dbCode) ex.value = dbCode;
    else if (ex.value) ex.value = replaceEmails(ex.value, '[email]');
  }
  delete event.server_name;
  return event;
}

// Chamada no começo do main() do server.ts. Sem SENTRY_DSN (ou se já iniciou), não faz nada.
// Senão, carrega o @sentry/node e inicia sem coletar dados da pessoa, com o scrubEvent no envio.
export async function initSentry(): Promise<void> {
  if (!env.SENTRY_DSN || sentry) return;
  const mod = await import('@sentry/node');
  mod.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT || env.NODE_ENV,
    release: `escambo-api@${buildInfo.version}+${buildInfo.commit}`,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    },
    // O rastro guardaria a URL de cada chamada de saída, e a do push identifica o aparelho.
    maxBreadcrumbs: 0,
    beforeSend: scrubEvent,
  });
  sentry = mod;
}

// Manda o erro ao Sentry se ele estiver ligado; senão não faz nada. Usada, por exemplo, no
// errorHandler (500), no scheduler dos jobs e no server.ts.
export function captureError(err: unknown): void {
  sentry?.captureException(err);
}

/**
 * Erro do navegador relatado pelo app (RNF-040). Vira um Error com a mensagem e a pilha que o app
 * mandou, marcado como do web; passa pelo mesmo scrubEvent (e-mail na mensagem vira "[email]").
 */
export function captureClientError(report: {
  kind: string;
  message: string;
  stack?: string;
  path: string;
}): void {
  if (!sentry) return;
  const err = new Error(report.message);
  err.name = 'ClientError';
  err.stack = report.stack ?? `ClientError: ${report.message}`;
  sentry.captureException(err, { tags: { source: 'web', kind: report.kind, path: report.path } });
}

/** Espera o envio do que está na fila (encerramento do processo). */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  await sentry?.flush(timeoutMs);
}
