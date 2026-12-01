import { env } from '../config/env';
import { logger } from '../config/logger';
import { jobDuration, jobRuns, registerJobMetrics } from '../config/metrics';
import { captureError } from '../config/sentry';
import { runExpireDeposits } from './expire-deposits';
import { runDailyDigest } from './daily-digest';
import { runDeadlineReminders } from './deadline-reminders';
import { runExpireExports } from './expire-exports';
import { runExpireProposals } from './expire-proposals';
import { runModerationSlaReport } from './moderation-sla-report';
import { runOverdueContracts } from './overdue-contracts';
import { runPurgeAttachments } from './purge-attachments';
import { runPurgeAuditLogs } from './purge-audit-logs';
import { runPurgePushSubscriptions } from './purge-push-subscriptions';
import { runPurgeQuarantine } from './purge-quarantine';
import { runQuietPushSummary } from './quiet-push-summary';
import { runReportSnapshots } from './report-snapshots';
import { runRepairDeadlines } from './repair-deadlines';
import { runReconcileDropoutReviews } from './reconcile-dropout-reviews';
import { runSavedSearchAlerts } from './saved-search-alerts';
import { runTacitApproval } from './tacit-approval';
import { runSupportMaintenance } from './support-maintenance';

/**
 * Agendador de jobs em background, no próprio processo da API.
 *
 * - Roda todos os jobs a cada JOBS_INTERVAL_MS (a primeira vez logo após subir).
 * - Nunca sobrepõe execuções: se a rodada anterior ainda está em andamento, pula.
 * - Falha de um job é registrada e não afeta os outros nem o servidor HTTP.
 * - Em cluster, ligue JOBS_ENABLED em UMA instância (ou use `npm run jobs:run` num cron).
 */

export interface Job {
  name: string;
  run: () => Promise<unknown>;
}

/**
 * A ordem importa: o reparo dos prazos vem antes de quem os lê (ADR 57); as sanções de prazo
 * vêm antes do resumo diário, para o que aconteceu às 9h entrar no resumo de quem escolheu 9h.
 * Os lembretes (ADR 58) vêm depois das sanções, para não lembrar o que acabou de acontecer, e
 * antes do resumo, para o lembrete das 9h entrar no resumo de quem escolheu 9h.
 */
export const JOBS: Job[] = [
  { name: 'repair-deadlines', run: () => runRepairDeadlines() },
  { name: 'tacit-approval', run: () => runTacitApproval() },
  { name: 'expire-proposals', run: () => runExpireProposals() },
  { name: 'overdue-contracts', run: () => runOverdueContracts() },
  { name: 'deadline-reminders', run: () => runDeadlineReminders() },
  { name: 'reconcile-dropout-reviews', run: () => runReconcileDropoutReviews() },
  { name: 'support-maintenance', run: () => runSupportMaintenance() },
  { name: 'daily-digest', run: () => runDailyDigest() },
  { name: 'moderation-sla-report', run: () => runModerationSlaReport() },
  { name: 'quiet-push-summary', run: () => runQuietPushSummary() },
  { name: 'expire-deposits', run: runExpireDeposits },
  { name: 'expire-exports', run: runExpireExports },
  { name: 'purge-attachments', run: () => runPurgeAttachments() },
  { name: 'purge-quarantine', run: () => runPurgeQuarantine() },
  { name: 'saved-search-alerts', run: () => runSavedSearchAlerts() },
  { name: 'purge-push-subscriptions', run: runPurgePushSubscriptions },
  { name: 'purge-audit-logs', run: runPurgeAuditLogs },
  // Por último: a fotografia do dia que fechou vem depois de tudo que a rodada ainda gravou nele.
  { name: 'report-snapshots', run: () => runReportSnapshots() },
];

registerJobMetrics(JOBS.map((j) => j.name));

let timer: NodeJS.Timeout | null = null;
let running = false;

// Uma rodada: roda os jobs da lista (JOBS por padrão) um por vez, na ordem. Chamada pelo timer do
// startJobs e pelo script run-jobs (npm run jobs:run). A falha de um job não para os outros.
export async function runAllJobs(jobs: Job[] = JOBS): Promise<void> {
  // 1. Trava: se a rodada anterior ainda roda, pula esta.
  if (running) {
    logger.warn('jobs: rodada anterior ainda em andamento; pulando');
    return;
  }
  running = true;
  try {
    for (const job of jobs) {
      const started = Date.now();
      const end = jobDuration.startTimer({ job_name: job.name });
      try {
        // 2. Roda o job e conta o sucesso na métrica e no log.
        const result = await job.run();
        jobRuns.inc({ job_name: job.name, outcome: 'ok' });
        logger.info({ job: job.name, ms: Date.now() - started, result }, 'job concluído');
      } catch (err) {
        // 3. Falha: conta o erro, registra no log e manda ao Sentry; segue para o próximo job.
        jobRuns.inc({ job_name: job.name, outcome: 'error' });
        logger.error({ job: job.name, err }, 'job falhou');
        captureError(err);
      } finally {
        end();
      }
    }
  } finally {
    running = false;
  }
}

// Chamada pelo server.ts quando a porta abre. Só age com JOBS_ENABLED e se ainda não começou:
// a primeira rodada sai 15 s depois e as seguintes a cada JOBS_INTERVAL_MS.
export function startJobs(): void {
  if (!env.JOBS_ENABLED || timer) return;
  const first = setTimeout(() => void runAllJobs(), 15_000);
  first.unref();
  timer = setInterval(() => void runAllJobs(), env.JOBS_INTERVAL_MS);
  timer.unref(); // não segura o processo vivo no encerramento
  logger.info(
    { intervalMs: env.JOBS_INTERVAL_MS, jobs: JOBS.map((j) => j.name) },
    'jobs agendados',
  );
}

// Para o timer das rodadas (chamada no shutdown do server.ts). Não interrompe a rodada que já roda.
export function stopJobs(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
