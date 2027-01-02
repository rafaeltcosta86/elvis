import { Queue, Worker } from 'bullmq';
import { onJobFailed, onJobCompleted, checkQueueHealth } from './alertService';
import { vaultMirrorJob, checkVaultHealth } from '../jobs/vaultMirror';

const redisConnection = {
  host: process.env.REDIS_HOST || 'redis',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
};

export const schedulerQueue = new Queue('scheduler', { connection: redisConnection });

/**
 * Jobs proativos (mensagens que o Elvis manda sem ser pedido). Desde 2026-12-26 a
 * proatividade é exclusiva do Claude Duet (briefing da manhã e check-ins de lá),
 * para o dono não receber tudo em dobro. Ficam desligados por padrão e voltam com
 * PROACTIVE_JOBS_ENABLED=true. Lembretes pedidos pelo dono (reminder) e o
 * health-check da fila continuam sempre ligados.
 */
export const PROACTIVE_JOBS = ['briefing', 'checkin', 'review', 'emailSummary', 'weeklyReport'] as const;

function isProactiveJob(name: string): boolean {
  return (PROACTIVE_JOBS as readonly string[]).includes(name);
}

export function proactiveJobsEnabled(): boolean {
  return process.env.PROACTIVE_JOBS_ENABLED === 'true';
}

/** Remove do Redis os agendamentos recorrentes antigos dos jobs proativos. */
async function removeProactiveRepeatables(): Promise<number> {
  const repeatables = await schedulerQueue.getRepeatableJobs();
  let removed = 0;
  for (const r of repeatables) {
    if (isProactiveJob(r.name)) {
      await schedulerQueue.removeRepeatableByKey(r.key);
      removed++;
    }
  }
  return removed;
}

export async function initScheduler(
  briefingHandler: (job: any) => Promise<void>,
  checkinHandler: (job: any) => Promise<void>,
  reviewHandler: (job: any) => Promise<void>,
  emailHandler: (job: any) => Promise<void>,
  weeklyReportHandler: (job: any) => Promise<void>,
  reminderHandler: () => Promise<void>
): Promise<Worker> {
  // Create worker
  const worker = new Worker('scheduler', async (job) => {
    if (process.env.JOBS_ENABLED === 'false') {
      console.log('[SKIP] jobs disabled via JOBS_ENABLED=false');
      return;
    }

    if (isProactiveJob(job.name) && !proactiveJobsEnabled()) {
      console.log(`[SKIP] ${job.name}: proatividade é do Claude Duet (PROACTIVE_JOBS_ENABLED != true)`);
      return;
    }

    switch (job.name) {
      case 'briefing':
        await briefingHandler(job);
        break;
      case 'checkin':
        await checkinHandler(job);
        break;
      case 'review':
        await reviewHandler(job);
        break;
      case 'emailSummary':
        await emailHandler(job);
        break;
      case 'weeklyReport':
        await weeklyReportHandler(job);
        break;
      case 'reminder':
        await reminderHandler();
        break;
      case 'queueHealthCheck':
        await checkQueueHealth();
        await checkVaultHealth();
        break;
      case 'vaultMirror':
        await vaultMirrorJob();
        break;
      default:
        console.log(`unknown job: ${job.name}`);
    }
  }, { connection: redisConnection });

  worker.on('completed', (job) => {
    console.log(`job completed: ${job.name}`);
    onJobCompleted(job.name);
  });

  worker.on('failed', (job, err) => {
    console.error(`job failed: ${job?.name}`, err);
    void onJobFailed(job?.name, err);
  });

  // Register cron jobs (timezone: America/Sao_Paulo)
  const proactive = proactiveJobsEnabled();
  if (!proactive) {
    const removed = await removeProactiveRepeatables();
    console.log(`proactive jobs disabled (Claude Duet cuida da proatividade); ${removed} agendamento(s) antigo(s) removido(s)`);
  }

  if (proactive) {
    await schedulerQueue.add(
      'briefing',
      {},
      {
        repeat: {
          pattern: '30 7 * * *', // 07:30 every day
          tz: 'America/Sao_Paulo',
        },
        removeOnComplete: true,
      }
    );

    await schedulerQueue.add(
      'checkin',
      {},
      {
        repeat: {
          pattern: '30 13 * * *', // 13:30 every day
          tz: 'America/Sao_Paulo',
        },
        removeOnComplete: true,
      }
    );

    await schedulerQueue.add(
      'review',
      {},
      {
        repeat: {
          pattern: '0 20 * * *', // 20:00 every day
          tz: 'America/Sao_Paulo',
        },
        removeOnComplete: true,
      }
    );

    await schedulerQueue.add(
      'emailSummary',
      {},
      {
        repeat: {
          pattern: '0 18 * * *', // 18:00 every day
          tz: 'America/Sao_Paulo',
        },
        removeOnComplete: true,
      }
    );

    await schedulerQueue.add(
      'weeklyReport',
      {},
      {
        repeat: {
          pattern: '0 20 * * 0', // 20:00 every Sunday
          tz: 'America/Sao_Paulo',
        },
        removeOnComplete: true,
      }
    );
  }

  await schedulerQueue.add(
    'reminder',
    {},
    {
      repeat: {
        pattern: '* * * * *', // every minute
        tz: 'America/Sao_Paulo',
      },
      removeOnComplete: true,
    }
  );

  await schedulerQueue.add(
    'queueHealthCheck',
    {},
    {
      repeat: {
        pattern: '0 * * * *', // every hour
        tz: 'America/Sao_Paulo',
      },
      removeOnComplete: true,
    }
  );

  // Espelho do cofre do Obsidian para o Claude Duet (issue #115). Sem configuração, só registra o estado.
  await schedulerQueue.add(
    'vaultMirror',
    {},
    {
      repeat: {
        pattern: '*/15 * * * *', // a cada 15 min
        tz: 'America/Sao_Paulo',
      },
      removeOnComplete: true,
    }
  );

  console.log('scheduler initialized');
  console.log(
    proactive
      ? '8 cron jobs registered: briefing (07:30), checkin (13:30), review (20:00), emailSummary (18:00), weeklyReport (Sun 20:00), reminder (every minute), queueHealthCheck (hourly), vaultMirror (every 15 min)'
      : '3 cron jobs registered: reminder (every minute), queueHealthCheck (hourly), vaultMirror (every 15 min)'
  );

  return worker;
}
