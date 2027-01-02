import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../messenger', () => ({
  sendMessage: vi.fn(),
}));

vi.mock('../quietHours', () => ({
  isQuietHours: vi.fn(() => false),
}));

vi.mock('../scheduler', () => ({
  schedulerQueue: {
    getJobCounts: vi.fn(),
    getJobs: vi.fn(),
  },
}));

import { sendAlert, onJobFailed, onJobCompleted, checkQueueHealth, isTransientDbError, resetDbOutageState } from '../alertService';
import { sendMessage } from '../messenger';
import { isQuietHours } from '../quietHours';
import { schedulerQueue } from '../scheduler';

describe('alertService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OWNER_PHONE = '5511999990000';
    vi.mocked(isQuietHours).mockReturnValue(false);
    resetDbOutageState();
  });

  describe('sendAlert', () => {
    it('sends WhatsApp alert to owner', async () => {
      await sendAlert('something broke');
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('something broke')
      );
    });

    it('suppresses alert during quiet hours', async () => {
      vi.mocked(isQuietHours).mockReturnValue(true);
      await sendAlert('night issue');
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('onJobFailed', () => {
    it('sends alert with job name and error message', async () => {
      await onJobFailed('briefing', new Error('timeout'));
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('"briefing"')
      );
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('timeout')
      );
    });

    it('handles undefined job name gracefully', async () => {
      await onJobFailed(undefined, new Error('crash'));
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('"unknown"')
      );
    });
  });

  describe('checkQueueHealth', () => {
    it('does not alert when queue is healthy', async () => {
      vi.mocked(schedulerQueue.getJobCounts).mockResolvedValue({ waiting: 0, active: 1, failed: 0 } as any);
      await checkQueueHealth();
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('alerts when stuck jobs exceed threshold', async () => {
      vi.mocked(schedulerQueue.getJobCounts).mockResolvedValue({ waiting: 15, active: 10, failed: 0 } as any);
      process.env.QUEUE_STUCK_THRESHOLD = '20';
      await checkQueueHealth();
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('Fila travada')
      );
    });

    it('alerts when there are failed jobs in the last hour', async () => {
      const now = Date.parse('2027-01-02T01:00:00Z');
      vi.mocked(schedulerQueue.getJobCounts).mockResolvedValue({ waiting: 0, active: 0, failed: 3 } as any);
      vi.mocked(schedulerQueue.getJobs).mockResolvedValue([
        { finishedOn: now - 5 * 60_000, failedReason: 'timeout' },
        { finishedOn: now - 10 * 60_000, failedReason: 'boom' },
        { finishedOn: now - 20 * 60_000, failedReason: 'erro' },
      ] as any);
      await checkQueueHealth(now);
      expect(sendMessage).toHaveBeenCalledWith(
        '5511999990000',
        expect.stringContaining('3 job(s)')
      );
    });

    it('ignores old failures and short database outages', async () => {
      const now = Date.parse('2027-01-02T01:00:00Z');
      vi.mocked(schedulerQueue.getJobCounts).mockResolvedValue({ waiting: 0, active: 0, failed: 2 } as any);
      vi.mocked(schedulerQueue.getJobs).mockResolvedValue([
        { finishedOn: now - 3 * 3600_000, failedReason: 'erro antigo' },
        { finishedOn: now - 15 * 60_000, failedReason: 'FATAL: the database system is shutting down' },
      ] as any);
      await checkQueueHealth(now);
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('falhas de conexão com o banco (deploy)', () => {
    const shutdown = new Error('Invalid `prisma.reminder.findMany()` invocation: FATAL: the database system is shutting down');
    const t0 = Date.parse('2027-01-02T00:44:00Z');

    it('reconhece erros de conexão do Postgres e do Prisma', () => {
      expect(isTransientDbError(shutdown)).toBe(true);
      expect(isTransientDbError(Object.assign(new Error('x'), { code: 'P1001' }))).toBe(true);
      expect(isTransientDbError(new Error("Can't reach database server at `postgres:5432`"))).toBe(true);
      expect(isTransientDbError(new Error('Unique constraint failed'))).toBe(false);
    });

    it('não alerta uma queda curta do banco, como a do deploy', async () => {
      await onJobFailed('reminder', shutdown, t0);
      await onJobFailed('reminder', shutdown, t0 + 60_000);
      onJobCompleted('reminder');
      await onJobFailed('reminder', shutdown, t0 + 30 * 60_000);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('alerta uma vez se o banco ficar fora além do prazo', async () => {
      for (let m = 0; m <= 15; m++) await onJobFailed('reminder', shutdown, t0 + m * 60_000);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendMessage).mock.calls[0][1]).toContain('banco de dados não responde');
    });

    it('falha que não é de conexão continua alertando na hora', async () => {
      await onJobFailed('reminder', new Error('Unique constraint failed'), t0);
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });
  });
});
