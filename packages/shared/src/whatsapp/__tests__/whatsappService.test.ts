import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createWhatsAppService, classifySendError } from '../whatsappService';
import type { RateLimitStore } from '../whatsappService';

// Controllable in-memory store for tests
function makeStore(counts: Record<string, number> = {}): RateLimitStore {
  const data: Record<string, number> = { ...counts };
  return {
    async increment(key: string): Promise<number> {
      data[key] = (data[key] ?? 0) + 1;
      return data[key];
    },
  };
}

const consoleSpy = {
  log: vi.spyOn(console, 'log').mockImplementation(() => {}),
  warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  error: vi.spyOn(console, 'error').mockImplementation(() => {}),
};

beforeEach(() => {
  vi.clearAllMocks();
  // Reset env vars to safe defaults
  delete process.env.WHATSAPP_ENABLED;
  delete process.env.WHATSAPP_PROVIDER;
  delete process.env.WHATSAPP_ALLOWLIST;
  delete process.env.WHATSAPP_RATE_LIMIT_HOUR;
  delete process.env.WHATSAPP_RATE_LIMIT_DAY;
  process.env.OWNER_PHONE = '5511999990000';
});

describe('kill switch', () => {
  it('mocks send when WHATSAPP_ENABLED is not set', async () => {
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511999990000', 'hello');
    expect(consoleSpy.log).toHaveBeenCalledWith(expect.stringContaining('[MOCK WhatsApp]'));
  });

  it('mocks send when WHATSAPP_ENABLED=false', async () => {
    process.env.WHATSAPP_ENABLED = 'false';
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511999990000', 'hello');
    expect(consoleSpy.log).toHaveBeenCalledWith(expect.stringContaining('[MOCK WhatsApp]'));
  });

  it('uses adapter when WHATSAPP_ENABLED=true and provider=mock', async () => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PROVIDER = 'mock';
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511999990000', 'hello');
    expect(consoleSpy.log).toHaveBeenCalledWith(expect.stringContaining('[MOCK WhatsApp]'));
  });
});

describe('allowlist', () => {
  beforeEach(() => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PROVIDER = 'mock';
  });

  it('allows OWNER_PHONE when allowlist is empty', async () => {
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511999990000', 'hi');
    expect(consoleSpy.warn).not.toHaveBeenCalledWith(expect.stringContaining('blocked'));
  });

  it('blocks numbers not in allowlist', async () => {
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511888880000', 'hi');
    expect(consoleSpy.warn).toHaveBeenCalledWith(expect.stringContaining('blocked'));
  });

  it('allows extra numbers in WHATSAPP_ALLOWLIST', async () => {
    process.env.WHATSAPP_ALLOWLIST = '5511888880000';
    const svc = createWhatsAppService(makeStore());
    await svc.send('5511888880000', 'hi');
    expect(consoleSpy.warn).not.toHaveBeenCalledWith(expect.stringContaining('blocked'));
  });

  it('allows all when WHATSAPP_ALLOWLIST=*', async () => {
    process.env.WHATSAPP_ALLOWLIST = '*';
    const svc = createWhatsAppService(makeStore());
    await svc.send('5519999999999', 'hi');
    expect(consoleSpy.warn).not.toHaveBeenCalledWith(expect.stringContaining('blocked'));
  });
});

describe('rate limit (só terceiros)', () => {
  const THIRD = '5511888880000';
  beforeEach(() => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PROVIDER = 'mock';
    process.env.WHATSAPP_ALLOWLIST = THIRD;
    process.env.WHATSAPP_RATE_LIMIT_HOUR = '3';
    process.env.WHATSAPP_RATE_LIMIT_DAY = '10';
  });

  it('allows sends within hour limit', async () => {
    const store = makeStore();
    const svc = createWhatsAppService(store);
    await svc.send(THIRD, 'msg1');
    await svc.send(THIRD, 'msg2');
    const third = await svc.send(THIRD, 'msg3');
    expect(third).toEqual({ ok: true });
    expect(consoleSpy.warn).not.toHaveBeenCalledWith(expect.stringContaining('rate limit'));
  });

  it('blocks send when hour limit exceeded and says so in the result', async () => {
    // Pre-fill store so next send is the 4th (> limit of 3)
    const hourKey = `wapp:rl:h:${new Date().toISOString().slice(0, 13)}`;
    const store = makeStore({ [hourKey]: 3 });
    const svc = createWhatsAppService(store);
    const result = await svc.send(THIRD, 'over limit');
    expect(consoleSpy.warn).toHaveBeenCalledWith(expect.stringContaining('rate limit (hour)'));
    expect(result).toMatchObject({ ok: false, reason: 'rate_limited' });
  });

  it('blocks send when day limit exceeded', async () => {
    const dayKey = `wapp:rl:d:${new Date().toISOString().slice(0, 10)}`;
    const store = makeStore({ [dayKey]: 10 });
    const svc = createWhatsAppService(store);
    const result = await svc.send(THIRD, 'over daily limit');
    expect(consoleSpy.warn).toHaveBeenCalledWith(expect.stringContaining('rate limit (day)'));
    expect(result).toMatchObject({ ok: false, reason: 'rate_limited' });
  });

  it('never rate-limits replies to the owner (phone, 9th digit, @lid, command group)', async () => {
    process.env.COMMAND_GROUP_JID = '120363000000000000@g.us';
    const hourKey = `wapp:rl:h:${new Date().toISOString().slice(0, 13)}`;
    const dayKey = `wapp:rl:d:${new Date().toISOString().slice(0, 10)}`;
    const store = makeStore({ [hourKey]: 999, [dayKey]: 999 });
    const svc = createWhatsAppService(store);
    for (const to of [
      '5511999990000',
      '551199990000',
      '5511999990000@s.whatsapp.net',
      '123456789@lid',
      '120363000000000000@g.us',
    ]) {
      expect(await svc.send(to, 'resposta ao dono')).toEqual({ ok: true });
    }
    expect(consoleSpy.warn).not.toHaveBeenCalledWith(expect.stringContaining('rate limit'));
    delete process.env.COMMAND_GROUP_JID;
  });

  it('owner replies do not use up the third-party quota', async () => {
    const store = makeStore();
    const svc = createWhatsAppService(store);
    for (let i = 0; i < 20; i++) await svc.send('5511999990000', `r${i}`);
    expect(await svc.send(THIRD, 'para terceiro')).toEqual({ ok: true });
  });
});

describe('error handling', () => {
  it('never throws when the store fails before sending, and reports failed', async () => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PROVIDER = 'mock';
    process.env.WHATSAPP_ALLOWLIST = '5511888880000';
    const store: RateLimitStore = {
      async increment() { throw new Error('redis down'); },
    };
    const svc = createWhatsAppService(store);
    await expect(svc.send('5511888880000', 'test')).resolves.toMatchObject({ ok: false, reason: 'failed' });
  });

  it('reports blocked when the number is not in the allowlist', async () => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PROVIDER = 'mock';
    const svc = createWhatsAppService(makeStore());
    await expect(svc.send('5511777770000', 'x')).resolves.toMatchObject({ ok: false, reason: 'blocked' });
  });

  it('reports ok (mocked) when sending is switched off', async () => {
    const svc = createWhatsAppService(makeStore());
    await expect(svc.send('5511777770000', 'x')).resolves.toEqual({ ok: true, mocked: true });
  });
});

describe('classifySendError', () => {
  it('timeout or dropped connection is unknown (may have been delivered)', () => {
    expect(classifySendError({ code: 'ECONNABORTED', message: 'timeout of 45000ms exceeded' })).toMatchObject({ reason: 'unknown' });
    expect(classifySendError({ code: 'ECONNRESET' })).toMatchObject({ reason: 'unknown' });
    expect(classifySendError(new Error('socket hang up'))).toMatchObject({ reason: 'unknown' });
  });

  it('an HTTP answer or a refused connection is failed (not delivered)', () => {
    expect(classifySendError({ response: { status: 503 } })).toMatchObject({ reason: 'failed', detail: 'HTTP 503' });
    expect(classifySendError({ code: 'ECONNREFUSED' })).toMatchObject({ reason: 'failed' });
  });
});
