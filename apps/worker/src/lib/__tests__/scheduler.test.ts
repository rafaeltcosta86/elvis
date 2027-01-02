import { describe, it, expect, beforeEach, vi } from 'vitest';

const queueMock = vi.hoisted(() => ({
  add: vi.fn(),
  getRepeatableJobs: vi.fn(),
  removeRepeatableByKey: vi.fn(),
}));
const workerState = vi.hoisted(() => ({ processor: null as null | ((job: any) => Promise<void>) }));

vi.mock('bullmq', () => ({
  Queue: vi.fn(() => queueMock),
  Worker: vi.fn((_name: string, processor: (job: any) => Promise<void>) => {
    workerState.processor = processor;
    return { on: vi.fn() };
  }),
}));

vi.mock('../alertService', () => ({
  onJobFailed: vi.fn(),
  onJobCompleted: vi.fn(),
  checkQueueHealth: vi.fn(),
}));

vi.mock('../../jobs/vaultMirror', () => ({
  vaultMirrorJob: vi.fn(),
  checkVaultHealth: vi.fn(),
}));

import { initScheduler, PROACTIVE_JOBS } from '../scheduler';
import { vaultMirrorJob, checkVaultHealth } from '../../jobs/vaultMirror';
import { checkQueueHealth } from '../alertService';

const handlers = {
  briefing: vi.fn(),
  checkin: vi.fn(),
  review: vi.fn(),
  email: vi.fn(),
  weekly: vi.fn(),
  reminder: vi.fn(),
};

async function init() {
  await initScheduler(
    handlers.briefing,
    handlers.checkin,
    handlers.review,
    handlers.email,
    handlers.weekly,
    handlers.reminder,
  );
}

const addedNames = () => queueMock.add.mock.calls.map((c) => c[0]);

describe('scheduler — proatividade exclusiva do Claude Duet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PROACTIVE_JOBS_ENABLED;
    delete process.env.JOBS_ENABLED;
    queueMock.getRepeatableJobs.mockResolvedValue([]);
  });

  it('por padrão registra só reminder, queueHealthCheck e o espelho do cofre', async () => {
    await init();
    expect(addedNames().sort()).toEqual(['queueHealthCheck', 'reminder', 'vaultMirror']);
  });

  it('remove do Redis os agendamentos antigos dos jobs proativos', async () => {
    queueMock.getRepeatableJobs.mockResolvedValue([
      { name: 'briefing', key: 'k-briefing' },
      { name: 'weeklyReport', key: 'k-weekly' },
      { name: 'reminder', key: 'k-reminder' },
    ]);
    await init();
    const removed = queueMock.removeRepeatableByKey.mock.calls.map((c) => c[0]);
    expect(removed.sort()).toEqual(['k-briefing', 'k-weekly']);
  });

  it('ignora job proativo que ainda chegue à fila (disparo manual ou resto antigo)', async () => {
    await init();
    for (const name of PROACTIVE_JOBS) {
      await workerState.processor!({ name });
    }
    expect(handlers.briefing).not.toHaveBeenCalled();
    expect(handlers.checkin).not.toHaveBeenCalled();
    expect(handlers.review).not.toHaveBeenCalled();
    expect(handlers.email).not.toHaveBeenCalled();
    expect(handlers.weekly).not.toHaveBeenCalled();
  });

  it('continua executando lembretes e health-check da fila', async () => {
    await init();
    await workerState.processor!({ name: 'reminder' });
    await workerState.processor!({ name: 'queueHealthCheck' });
    expect(handlers.reminder).toHaveBeenCalledTimes(1);
    expect(checkQueueHealth).toHaveBeenCalledTimes(1);
    expect(checkVaultHealth).toHaveBeenCalledTimes(1);
  });

  it('roda o espelho do cofre (issue #115)', async () => {
    await init();
    await workerState.processor!({ name: 'vaultMirror' });
    expect(vaultMirrorJob).toHaveBeenCalledTimes(1);
  });

  it('PROACTIVE_JOBS_ENABLED=true religa tudo (reversível)', async () => {
    process.env.PROACTIVE_JOBS_ENABLED = 'true';
    await init();
    expect(addedNames().sort()).toEqual(
      ['briefing', 'checkin', 'emailSummary', 'queueHealthCheck', 'reminder', 'review', 'vaultMirror', 'weeklyReport'],
    );
    expect(queueMock.removeRepeatableByKey).not.toHaveBeenCalled();
    await workerState.processor!({ name: 'briefing' });
    expect(handlers.briefing).toHaveBeenCalledTimes(1);
  });
});
