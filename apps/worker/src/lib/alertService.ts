import { sendMessage } from './messenger';
import { isQuietHours } from './quietHours';
import { schedulerQueue } from './scheduler';

const OWNER_PHONE = () => process.env.OWNER_PHONE || '551199999999';
const QUEUE_STUCK_THRESHOLD = parseInt(process.env.QUEUE_STUCK_THRESHOLD || '20', 10);

/**
 * Por quanto tempo uma falha de conexão com o banco pode durar antes de virar alerta. O deploy
 * automático reinicia o Postgres a cada merge, e o job de lembrete (de minuto em minuto) pega o banco
 * desligando; isso não é problema. Se o banco continuar fora depois desse prazo, aí o alerta sai.
 */
const DB_OUTAGE_ALERT_AFTER_MS = () =>
  parseInt(process.env.DB_OUTAGE_ALERT_AFTER_MIN || '10', 10) * 60_000;

/** Janela do health-check de hora em hora: só conta falhas recentes, não o histórico da fila. */
const FAILED_WINDOW_MS = 65 * 60_000;

// Erros de conexão do Prisma/Postgres (banco reiniciando, fora do ar ou recusando conexão).
const TRANSIENT_DB_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017']);
const TRANSIENT_DB_PATTERN =
  /database system is (shutting down|starting up|in recovery mode|not yet accepting connections)|can't reach database server|server has closed the connection|connection terminated|terminating connection due to administrator command|ECONNREFUSED|ECONNRESET|timed out fetching a new connection/i;

export function isTransientDbError(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && TRANSIENT_DB_CODES.has(e.code)) return true;
  const message = typeof err === 'string' ? err : typeof e.message === 'string' ? e.message : '';
  return TRANSIENT_DB_PATTERN.test(message);
}

// Por job: quando começou a sequência de falhas de conexão, e se o alerta dessa sequência já saiu.
const dbFailingSince = new Map<string, number>();
const dbOutageAlerted = new Set<string>();

export async function sendAlert(message: string): Promise<void> {
  if (isQuietHours()) {
    console.warn(`[ALERT suppressed - quiet hours] ${message}`);
    return;
  }
  console.warn(`[ALERT] ${message}`);
  await sendMessage(OWNER_PHONE(), `⚠️ Elvis Alert\n${message}`);
}

export async function onJobFailed(jobName: string | undefined, err: Error, now: number = Date.now()): Promise<void> {
  const name = jobName ?? 'unknown';
  if (isTransientDbError(err)) {
    const since = dbFailingSince.get(name) ?? now;
    dbFailingSince.set(name, since);
    const minutes = Math.round((now - since) / 60_000);
    if (now - since < DB_OUTAGE_ALERT_AFTER_MS()) {
      console.warn(`[ALERT held - banco indisponível há ${minutes} min, provável deploy] Job "${name}": ${err.message}`);
      return;
    }
    if (dbOutageAlerted.has(name)) return; // um alerta por queda, não um por minuto
    dbOutageAlerted.add(name);
    await sendAlert(`Job "${name}" falha há ${minutes} min: o banco de dados não responde (${err.message})`);
    return;
  }
  await sendAlert(`Job "${name}" falhou: ${err.message}`);
}

/** Job rodou bem: encerra a sequência de falhas de conexão desse job. */
export function onJobCompleted(jobName: string | undefined): void {
  const name = jobName ?? 'unknown';
  dbFailingSince.delete(name);
  dbOutageAlerted.delete(name);
}

/** Só para testes. */
export function resetDbOutageState(): void {
  dbFailingSince.clear();
  dbOutageAlerted.clear();
}

export async function checkQueueHealth(now: number = Date.now()): Promise<void> {
  const counts = await schedulerQueue.getJobCounts('waiting', 'active', 'failed');
  const stuck = (counts.waiting ?? 0) + (counts.active ?? 0);

  if (stuck > QUEUE_STUCK_THRESHOLD) {
    await sendAlert(
      `Fila travada: ${stuck} jobs pendentes/ativos (threshold: ${QUEUE_STUCK_THRESHOLD})`
    );
  }

  if ((counts.failed ?? 0) > 0) {
    // Jobs que falharam continuam na fila como "failed". Conta só os da última hora e deixa de fora as
    // quedas curtas do banco (o onJobFailed já alerta se a queda passar do prazo).
    const failed = await schedulerQueue.getJobs(['failed'], 0, 99);
    const recent = failed.filter(
      (job) =>
        job &&
        (job.finishedOn ?? job.timestamp ?? 0) >= now - FAILED_WINDOW_MS &&
        !isTransientDbError(job.failedReason ?? '')
    );
    if (recent.length > 0) {
      await sendAlert(`${recent.length} job(s) falharam na última hora`);
    }
  }
}
