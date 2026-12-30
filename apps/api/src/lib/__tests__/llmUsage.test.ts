import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../prisma', () => ({
  default: {
    llmUsage: { create: vi.fn(), aggregate: vi.fn(), groupBy: vi.fn() },
  },
}));
vi.mock('../redis', () => ({ default: { set: vi.fn() } }));
vi.mock('../nanoclawClient', () => ({ sendWhatsApp: vi.fn() }));

import prisma from '../prisma';
import redis from '../redis';
import { sendWhatsApp } from '../nanoclawClient';
import { recordUsage, formatCostReport, maybeWarnBudget, getCostSummary, getMonitorCostSummary } from '../llmUsage';

// 15:00 em São Paulo (fora do horário de silêncio) e 23:30 em São Paulo (dentro)
const DAYTIME = new Date('2026-12-20T18:00:00Z');
const NIGHT = new Date('2026-12-21T02:30:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.LLM_MONTHLY_BUDGET_USD;
});

describe('recordUsage', () => {
  it('AC8: grava uma linha em LlmUsage com os 4 contadores, motivo de parada e custo', async () => {
    const cost = await recordUsage({
      conversationId: 'conv-1',
      model: 'claude-sonnet-5-6',
      usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000 },
      stopReason: 'end_turn',
    });
    expect(cost).toBe(0.0078);
    expect(prisma.llmUsage.create).toHaveBeenCalledWith({
      data: {
        conversation_id: 'conv-1',
        model: 'claude-sonnet-5-6',
        input_tokens: 1000,
        output_tokens: 500,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 3000,
        stop_reason: 'end_turn',
        web_search_requests: 0,
        web_fetch_requests: 0,
        cost_usd: 0.0078,
      },
    });
  });
});

describe('/custo', () => {
  it('AC9: mostra hoje, mês, conversas e % do teto padrão de US$50, no formato ternário', async () => {
    (prisma.llmUsage.aggregate as any)
      .mockResolvedValueOnce({ _sum: { cost_usd: 0.12 } })
      .mockResolvedValueOnce({ _sum: { cost_usd: 10 } })
      .mockResolvedValueOnce({ _sum: { cost_usd: 0.05 } })
      .mockResolvedValueOnce({ _sum: { cost_usd: 1.5, web_search_requests: 42 } });
    (prisma.llmUsage.groupBy as any)
      .mockResolvedValueOnce([{ conversation_id: 'a' }, { conversation_id: 'b' }])
      .mockResolvedValueOnce([{ conversation_id: 'monitor:1' }]);

    const text = await formatCostReport(DAYTIME);
    expect(text).toContain(
      'Monitor de preços (já incluído acima): hoje US$ 0,05, mês US$ 1,50 de US$ 10,00, 1 checagem(ns) e 42 busca(s) na web'
    );

    expect(text).toContain('Entendi');
    expect(text).toContain('Hoje: US$ 0,12');
    expect(text).toContain('Este mês: US$ 10,00 (20% do teto de US$ 50,00)');
    expect(text).toContain('Conversas no mês: 2');
    expect(text).toContain('Próximo passo');
  });

  it('respeita LLM_MONTHLY_BUDGET_USD', async () => {
    process.env.LLM_MONTHLY_BUDGET_USD = '20';
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: 10 } });
    (prisma.llmUsage.groupBy as any).mockResolvedValue([]);
    const s = await getCostSummary(DAYTIME);
    expect(s.budgetUsd).toBe(20);
    expect(s.percentOfBudget).toBe(50);
  });

  it('soma o mês a partir do dia 1 no fuso de São Paulo', async () => {
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: null } });
    (prisma.llmUsage.groupBy as any).mockResolvedValue([]);
    await getCostSummary(DAYTIME);
    const monthCall = (prisma.llmUsage.aggregate as any).mock.calls[1][0];
    expect(monthCall.where.created_at.gte.toISOString()).toBe('2026-12-01T03:00:00.000Z');
  });
});

describe('aviso de 80% do teto', () => {
  it('AC10: abaixo de 80% não avisa', async () => {
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: 39.99 } });
    expect(await maybeWarnBudget('5511', DAYTIME)).toBe(false);
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('AC10: ao passar de 80% avisa uma vez, marcando o mês no Redis', async () => {
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: 41 } });
    (redis.set as any).mockResolvedValueOnce('OK').mockResolvedValueOnce(null);

    expect(await maybeWarnBudget('5511', DAYTIME)).toBe(true);
    expect(await maybeWarnBudget('5511', DAYTIME)).toBe(false);

    expect(sendWhatsApp).toHaveBeenCalledTimes(1);
    expect((sendWhatsApp as any).mock.calls[0][0]).toBe('5511');
    expect((sendWhatsApp as any).mock.calls[0][1]).toContain('80%');
    const [key, , ex, , nx] = (redis.set as any).mock.calls[0];
    expect(key).toBe('llm:budget-warn:2026-12');
    expect(ex).toBe('EX');
    expect(nx).toBe('NX');
  });

  it('AC10: em horário de silêncio não avisa nem marca o mês', async () => {
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: 45 } });
    expect(await maybeWarnBudget('5511', NIGHT)).toBe(false);
    expect(redis.set).not.toHaveBeenCalled();
    expect(sendWhatsApp).not.toHaveBeenCalled();
  });

  it('erro no aviso não derruba quem chamou', async () => {
    (prisma.llmUsage.aggregate as any).mockRejectedValue(new Error('db fora'));
    await expect(maybeWarnBudget('5511', DAYTIME)).resolves.toBe(false);
  });
});

describe('custo do monitor de preços', () => {
  it('soma só as conversas monitor:* e respeita PRICE_MONITOR_MONTHLY_BUDGET_USD', async () => {
    process.env.PRICE_MONITOR_MONTHLY_BUDGET_USD = '4';
    (prisma.llmUsage.aggregate as any)
      .mockResolvedValueOnce({ _sum: { cost_usd: 0.2 } })
      .mockResolvedValueOnce({ _sum: { cost_usd: 3, web_search_requests: 9 } });
    (prisma.llmUsage.groupBy as any).mockResolvedValueOnce([{ conversation_id: 'monitor:x' }, { conversation_id: 'monitor:y' }]);
    const m = await getMonitorCostSummary(DAYTIME);
    expect(m).toEqual({ todayUsd: 0.2, monthUsd: 3, monthSearches: 9, runs: 2, budgetUsd: 4 });
    const where = (prisma.llmUsage.aggregate as any).mock.calls[0][0].where;
    expect(where.conversation_id).toEqual({ startsWith: 'monitor:' });
    delete process.env.PRICE_MONITOR_MONTHLY_BUDGET_USD;
  });

  it('o número de conversas do /custo não conta as checagens do monitor', async () => {
    (prisma.llmUsage.aggregate as any).mockResolvedValue({ _sum: { cost_usd: 0 } });
    (prisma.llmUsage.groupBy as any).mockResolvedValue([]);
    await getCostSummary(DAYTIME);
    const where = (prisma.llmUsage.groupBy as any).mock.calls[0][0].where;
    expect(where.NOT).toEqual({ conversation_id: { startsWith: 'monitor:' } });
  });

  it('recordUsage grava as buscas na web e soma US$ 0,01 por busca', async () => {
    const cost = await recordUsage({
      conversationId: 'monitor:1',
      model: 'claude-sonnet-5-6',
      usage: { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3, web_fetch_requests: 2 } },
      stopReason: 'end_turn',
    });
    expect(cost).toBe(0.03);
    const data = (prisma.llmUsage.create as any).mock.calls[0][0].data;
    expect(data.web_search_requests).toBe(3);
    expect(data.web_fetch_requests).toBe(2);
  });
});
