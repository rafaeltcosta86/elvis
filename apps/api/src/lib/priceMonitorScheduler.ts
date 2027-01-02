import { Queue, Worker } from 'bullmq';
import { formatInTimeZone } from 'date-fns-tz';
import redis from './redis';
import { scheduledPriceMonitor } from './priceMonitor';
import { scheduledEmailWatch } from './emailWatch';
import { sanitizeError } from './logger';

/**
 * Agenda do monitor de preços: uma checagem por dia (PRICE_MONITOR_CRON, padrão 08:42 em São Paulo),
 * numa fila própria consumida pela api, onde ficam a chave da Anthropic e o registro de custo.
 * Na mesma fila, a vigia de e-mail (EMAIL_WATCH_CRON). PRICE_MONITOR_ENABLED=false desliga as duas. Sem itens na lista, a execução não chama a API e não custa nada.
 */

const QUEUE = 'price-monitor';
const JOB = 'priceMonitorDaily';
const EMAIL_JOB = 'emailWatchHourly';
const TIMEZONE = 'America/Sao_Paulo';

const connection = {
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
};

export function priceMonitorEnabled(): boolean {
  return process.env.PRICE_MONITOR_ENABLED !== 'false';
}

export async function startPriceMonitorScheduler(): Promise<void> {
  const queue = new Queue(QUEUE, { connection });
  for (const r of await queue.getRepeatableJobs()) await queue.removeRepeatableByKey(r.key);

  if (!priceMonitorEnabled()) {
    console.log('[priceMonitor] desligado (PRICE_MONITOR_ENABLED=false)');
    return;
  }

  const pattern = process.env.PRICE_MONITOR_CRON || '42 8 * * *';
  await queue.add(JOB, {}, { repeat: { pattern, tz: TIMEZONE }, removeOnComplete: true, removeOnFail: 50 });
  // Vigia de e-mail: só lê o Gmail, sem custo de API. Padrão: de hora em hora, das 7h às 22h.
  const emailPattern = process.env.EMAIL_WATCH_CRON || '5 7-22 * * *';
  await queue.add(EMAIL_JOB, {}, { repeat: { pattern: emailPattern, tz: TIMEZONE }, removeOnComplete: true, removeOnFail: 50 });

  const worker = new Worker(
    QUEUE,
    async (job) => {
      if (job.name === EMAIL_JOB) {
        const r = await scheduledEmailWatch();
        if (r.status !== 'empty') console.log(`[emailWatch] ${r.status}: ${r.hits.length} vigia(s) com e-mail novo`);
        return;
      }
      // Uma execução agendada por dia, mesmo se a fila repetir o job.
      const day = formatInTimeZone(new Date(), TIMEZONE, 'yyyy-MM-dd');
      if ((await redis.set(`monitor:daily:${day}`, '1', 'EX', 36 * 3600, 'NX')) !== 'OK') return;
      const result = await scheduledPriceMonitor();
      console.log(
        `[priceMonitor] ${result.status}: ${result.checks.length} checado(s), ${result.skipped.length} pulado(s), ` +
          `US$ ${result.runCostUsd.toFixed(4)}`
      );
    },
    { connection, concurrency: 1 }
  );
  worker.on('failed', (_job, err) => console.error('[priceMonitor] job falhou:', sanitizeError(err)));
  console.log(`[priceMonitor] agendado: "${pattern}"; vigia de e-mail: "${emailPattern}" (${TIMEZONE})`);
}
