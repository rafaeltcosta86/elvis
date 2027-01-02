import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../prisma', () => ({
  default: {
    emailWatch: { findMany: vi.fn(), count: vi.fn(), create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../redis', () => ({
  default: { get: vi.fn(), set: vi.fn().mockResolvedValue('OK'), del: vi.fn().mockResolvedValue(1), eval: vi.fn().mockResolvedValue(1) },
}));
vi.mock('../nanoclawClient', () => ({ sendWhatsApp: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock('../gmailClient', () => ({ createGmailClient: vi.fn() }));
vi.mock('../llmUsage', () => ({ isQuietHours: vi.fn().mockReturnValue(false) }));

import prisma from '../prisma';
import redis from '../redis';
import { sendWhatsApp } from '../nanoclawClient';
import { createGmailClient } from '../gmailClient';
import { isQuietHours } from '../llmUsage';
import {
  cleanSender,
  cleanKeyword,
  buildQuery,
  safeSubject,
  senderFromOwner,
  mayHaveSent,
  addEmailWatch,
  checkEmailWatches,
  scheduledEmailWatch,
  MAX_ACTIVE_WATCHES,
} from '../emailWatch';

const NOW = new Date('2027-01-02T13:05:00Z'); // 10:05 em São Paulo
const WATCH = { id: 'w1', label: 'Campanha Insider', sender: 'privalia', keywords: ['Insider'], last_checked_at: null, last_alert_at: null };
const mail = (id: string, from = 'Privalia <news@privalia.com>', subject = 'Insider: até 60% off') => ({
  id,
  from,
  subject,
  receivedAt: '2027-01-02T12:00:00Z',
  isReply: false,
  snippet: '',
});

let searchEmails: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OWNER_PHONE = '551199999999';
  (isQuietHours as any).mockReturnValue(false);
  (redis.get as any).mockResolvedValue(null);
  (redis.set as any).mockResolvedValue('OK');
  searchEmails = vi.fn();
  (createGmailClient as any).mockResolvedValue({ searchEmails });
  (prisma.emailWatch.findMany as any).mockResolvedValue([WATCH]);
});

describe('limpeza da entrada', () => {
  it('aceita domínio ou nome simples e recusa operadores', () => {
    expect(cleanSender('@Privalia.com.br')).toBe('privalia.com.br');
    expect(cleanSender('privalia OR banco')).toBeNull();
    expect(cleanKeyword('"Insider"')).toBe('Insider');
    expect(cleanKeyword('-Insider')).toBeNull();
    expect(cleanKeyword('OR')).toBeNull();
  });

  it('monta a busca do Gmail do remetente, com as palavras, nos últimos 3 dias', () => {
    expect(buildQuery({ sender: 'privalia', keywords: ['Insider', 'Insider Store'] })).toBe(
      'from:(privalia) ("Insider" OR "Insider Store") newer_than:3d'
    );
  });

  it('assunto vai sem link e cortado', () => {
    expect(safeSubject('Veja https://x.co/a já')).toBe('Veja [link] já');
    expect(safeSubject('Insider: ofertas.com.br/pague já')).toBe('Insider: [link] já');
    expect(safeSubject('Insider até 60% off')).toBe('Insider até 60% off');
    expect(safeSubject('Oferta em loja.xyz/pague')).toBe('Oferta em [link]');
    expect(safeSubject('Veja loja*.com/pague')).toBe('Veja [link]');
    expect(safeSubject('Tudo por R$ 99.90')).toBe('Tudo por R$ 99.90');
    expect(safeSubject('Itens da casa, p.ex. toalhas')).toBe('Itens da casa, p.ex. toalhas');
    expect(safeSubject('Veja em t.co agora')).toBe('Veja em [link] agora');
  });

  it('remetente só vale se estiver na mensagem do dono, sem aceitar prefixo parecido', () => {
    const msg = 'me avisa quando a Privalia mandar campanha da Insider';
    expect(senderFromOwner('privalia', msg)).toBe(true);
    expect(senderFromOwner('privalia.com.br', msg)).toBe(true);
    expect(senderFromOwner('privacidade', msg)).toBe(false);
    expect(senderFromOwner('bancofalso', msg)).toBe(false);
    expect(senderFromOwner('priv', msg)).toBe(false);
    expect(senderFromOwner('me@bancofalso.com', 'me avisa quando a Privalia mandar Insider')).toBe(false);
    expect(senderFromOwner('news@privalia.com', msg)).toBe(true);
    expect(senderFromOwner('magazine luiza', 'vigia a Magazine Luiza')).toBe(true);
    expect(senderFromOwner('magazine lu', 'vigia a Magazine Luiza')).toBe(false);
  });

  it('resultado incerto do envio conta como enviado, para não reenviar às cegas', () => {
    expect(mayHaveSent({ ok: true })).toBe(true);
    expect(mayHaveSent({ ok: false, reason: 'unknown' })).toBe(true);
    expect(mayHaveSent({ ok: false, reason: 'failed' })).toBe(false);
    expect(safeSubject('a'.repeat(200))).toHaveLength(148);
  });

  it(`recusa passar de ${MAX_ACTIVE_WATCHES} vigias`, async () => {
    (prisma.emailWatch.count as any).mockResolvedValue(MAX_ACTIVE_WATCHES);
    const r = await addEmailWatch({ descricao: 'x', remetente: 'privalia', palavras: ['Insider'] });
    expect(r.ok).toBe(false);
  });
});

describe('checkEmailWatches', () => {
  it('sem vigias não abre o Gmail', async () => {
    (prisma.emailWatch.findMany as any).mockResolvedValue([]);
    expect((await checkEmailWatches(NOW)).status).toBe('empty');
    expect(createGmailClient).not.toHaveBeenCalled();
  });

  it('devolve só e-mails do remetente que ainda não foram avisados', async () => {
    searchEmails.mockResolvedValue([mail('m1'), mail('m2'), mail('m3', 'Outra Loja <x@outra.com>')]);
    (redis.get as any).mockImplementation(async (k: string) => (k.endsWith(':m2') ? '1' : null));
    const r = await checkEmailWatches(NOW);
    expect(searchEmails).toHaveBeenCalledWith('from:(privalia) ("Insider") newer_than:3d', 50);
    expect(r.status).toBe('ok');
    expect(r.hits[0].emails.map((e) => e.id)).toEqual(['m1']);
  });

  it('sem token do Gmail vira gmail_error, sem lançar', async () => {
    (createGmailClient as any).mockRejectedValue(new Error('No Google OAuth token found'));
    const r = await checkEmailWatches(NOW);
    expect(r.status).toBe('gmail_error');
    expect(r.error).toContain('No Google OAuth token found');
  });
});

describe('scheduledEmailWatch', () => {
  it('avisa o dono uma vez por e-mail, sem links, e marca como visto', async () => {
    searchEmails.mockResolvedValue([mail('m1', 'Privalia <news@privalia.com>', 'Insider volta! https://privalia.com/x')]);
    await scheduledEmailWatch(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    const text = (sendWhatsApp as any).mock.calls[0][1] as string;
    expect(text).toContain('Entendi');
    expect(text).toContain('Campanha Insider');
    expect(text).toContain('[link]');
    expect(text).not.toContain('https://');
    expect(text).toContain('02/01 às 09:00');
    expect(redis.set).toHaveBeenCalledWith('emailwatch:seen:w1:m1', '1', 'EX', expect.any(Number));
  });

  it('aceita o remetente pelo nome de exibição quando o endereço é de outro domínio', async () => {
    searchEmails.mockResolvedValue([{ ...mail('m9', 'news@mail.vtex.com'), fromName: 'Privalia' }]);
    const r = await checkEmailWatches(NOW);
    expect(r.hits[0].emails.map((e) => e.id)).toEqual(['m9']);
  });

  it('se o aviso não sair, não marca como visto (tenta na próxima hora)', async () => {
    searchEmails.mockResolvedValue([mail('m1')]);
    (sendWhatsApp as any).mockResolvedValueOnce({ ok: false, reason: 'failed' });
    await scheduledEmailWatch(NOW);
    expect(redis.set).not.toHaveBeenCalledWith('emailwatch:seen:w1:m1', '1', 'EX', expect.any(Number));
    expect(prisma.emailWatch.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { last_alert_at: NOW } }));
  });

  it('nada novo, nada enviado', async () => {
    searchEmails.mockResolvedValue([]);
    await scheduledEmailWatch(NOW);
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('no horário de silêncio não lê nem avisa (sai de manhã)', async () => {
    (isQuietHours as any).mockReturnValue(true);
    await scheduledEmailWatch(NOW);
    expect(createGmailClient).not.toHaveBeenCalled();
  });

  it('Gmail sem acesso: avisa uma vez por dia com o passo para resolver', async () => {
    (createGmailClient as any).mockRejectedValue(new Error('No Google OAuth token found'));
    await scheduledEmailWatch(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect((sendWhatsApp as any).mock.calls[0][1]).toContain('gmail-oauth-bootstrap');
    (redis.set as any).mockImplementation(async (k: string) => (k === 'emailwatch:lock' ? 'OK' : null));
    await scheduledEmailWatch(NOW);
    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
  });

  it('se o aviso do erro do Gmail não sair, libera para tentar na próxima hora', async () => {
    (createGmailClient as any).mockRejectedValue(new Error('No Google OAuth token found'));
    (sendWhatsApp as any).mockResolvedValueOnce({ ok: false, reason: 'failed' });
    await scheduledEmailWatch(NOW);
    expect(redis.del).toHaveBeenCalledWith('emailwatch:gmail-fail-alert');
  });

  it('falha na busca de um vigia não segura o aviso dos outros', async () => {
    const W2 = { ...WATCH, id: 'w2', label: 'Outra', sender: 'outra' };
    (prisma.emailWatch.findMany as any).mockResolvedValue([WATCH, W2]);
    searchEmails.mockResolvedValueOnce([mail('m1')]).mockRejectedValueOnce(Object.assign(new Error('x'), { code: 401 }));
    const r = await scheduledEmailWatch(NOW);
    expect(r.status).toBe('gmail_error');
    expect((sendWhatsApp as any).mock.calls[0][1]).toContain('Campanha Insider');
    expect(redis.set).toHaveBeenCalledWith('emailwatch:seen:w1:m1', '1', 'EX', expect.any(Number));
  });

  it('acima do limite de resultados, o aviso diz que há mais e manda ver no Gmail', async () => {
    searchEmails.mockResolvedValue(Array.from({ length: 50 }, (_, i) => mail(`m${i}`)));
    await scheduledEmailWatch(NOW);
    const text = (sendWhatsApp as any).mock.calls[0][1] as string;
    expect(text).toContain('50 ou mais e-mail(s)');
    expect(text).toContain('veja a lista completa no Gmail');
  });

  it('envio que passa do prazo conta como incerto: marca visto e solta só a própria trava', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      searchEmails.mockResolvedValue([mail('m1')]);
      (sendWhatsApp as any).mockReturnValueOnce(new Promise(() => undefined));
      (redis.get as any).mockImplementation(async (k: string) => (k === 'emailwatch:lock' ? 'outra-checagem' : null));
      const run = scheduledEmailWatch(NOW);
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await run;
      expect(redis.set).toHaveBeenCalledWith('emailwatch:seen:w1:m1', '1', 'EX', expect.any(Number));
      expect(redis.del).not.toHaveBeenCalledWith('emailwatch:lock');
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining("redis.call('get'"), 1, 'emailwatch:lock', expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });

  it('com outra checagem rodando, não lê o Gmail de novo (evita aviso duplicado)', async () => {
    (redis.set as any).mockImplementation(async (k: string) => (k === 'emailwatch:lock' ? null : 'OK'));
    await scheduledEmailWatch(NOW);
    expect(createGmailClient).not.toHaveBeenCalled();
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });
});
