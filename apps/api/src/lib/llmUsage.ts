import { addMonths, getHours, startOfDay, startOfMonth, format } from 'date-fns';
import { utcToZonedTime, zonedTimeToUtc } from 'date-fns-tz';
import prisma from './prisma';
import redis from './redis';
import { sendWhatsApp } from './nanoclawClient';
import { computeCostUsd, type UsageCounts } from './llmPricing';
import { sanitizeError } from './logger';

/**
 * Registro e soma do custo do cérebro com Claude (issue #114): uma linha em LlmUsage
 * por resposta da API, comando /custo e aviso único por mês ao passar de 80% do teto.
 */
const TIMEZONE = 'America/Sao_Paulo';
const WARN_RATIO = 0.8;

export function monthlyBudgetUsd(): number {
  const value = Number(process.env.LLM_MONTHLY_BUDGET_USD);
  return Number.isFinite(value) && value > 0 ? value : 50;
}

export async function recordUsage(params: {
  conversationId: string;
  model: string;
  usage: UsageCounts;
  stopReason: string | null;
}): Promise<number> {
  const { conversationId, model, usage, stopReason } = params;
  const cost = computeCostUsd(model, usage);
  await prisma.llmUsage.create({
    data: {
      conversation_id: conversationId,
      model,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
      stop_reason: stopReason,
      web_search_requests: usage.server_tool_use?.web_search_requests ?? 0,
      web_fetch_requests: usage.server_tool_use?.web_fetch_requests ?? 0,
      cost_usd: cost,
    },
  });
  return cost;
}

function periodStarts(now: Date): { dayStart: Date; monthStart: Date; nextMonthStart: Date; monthKey: string } {
  const local = utcToZonedTime(now, TIMEZONE);
  const monthLocal = startOfMonth(local);
  return {
    dayStart: zonedTimeToUtc(startOfDay(local), TIMEZONE),
    monthStart: zonedTimeToUtc(monthLocal, TIMEZONE),
    nextMonthStart: zonedTimeToUtc(addMonths(monthLocal, 1), TIMEZONE),
    monthKey: format(local, 'yyyy-MM'),
  };
}

export interface CostSummary {
  todayUsd: number;
  monthUsd: number;
  conversations: number;
  budgetUsd: number;
  percentOfBudget: number;
}

/** Conversas do monitor de preços gravam conversation_id com este prefixo (um por execução). */
export const MONITOR_CONVERSATION_PREFIX = 'monitor:';

export function monitorMonthlyBudgetUsd(): number {
  const value = Number(process.env.PRICE_MONITOR_MONTHLY_BUDGET_USD);
  return Number.isFinite(value) && value > 0 ? value : 10;
}

export interface MonitorCostSummary {
  todayUsd: number;
  monthUsd: number;
  monthSearches: number;
  runs: number;
  budgetUsd: number;
}

/** Gasto do monitor de preços (parte do gasto total): hoje, no mês, buscas na web e execuções. */
export async function getMonitorCostSummary(now: Date = new Date()): Promise<MonitorCostSummary> {
  const { dayStart, monthStart } = periodStarts(now);
  const monitor = { conversation_id: { startsWith: MONITOR_CONVERSATION_PREFIX } };
  const [today, month, runs] = await Promise.all([
    prisma.llmUsage.aggregate({ _sum: { cost_usd: true }, where: { ...monitor, created_at: { gte: dayStart } } }),
    prisma.llmUsage.aggregate({
      _sum: { cost_usd: true, web_search_requests: true },
      where: { ...monitor, created_at: { gte: monthStart } },
    }),
    prisma.llmUsage.groupBy({ by: ['conversation_id'], where: { ...monitor, created_at: { gte: monthStart } } }),
  ]);
  return {
    todayUsd: Number(today._sum.cost_usd ?? 0),
    monthUsd: Number(month._sum.cost_usd ?? 0),
    monthSearches: Number(month._sum.web_search_requests ?? 0),
    runs: runs.length,
    budgetUsd: monitorMonthlyBudgetUsd(),
  };
}

export async function getCostSummary(now: Date = new Date()): Promise<CostSummary> {
  const { dayStart, monthStart } = periodStarts(now);
  const [today, month, conversations] = await Promise.all([
    prisma.llmUsage.aggregate({ _sum: { cost_usd: true }, where: { created_at: { gte: dayStart } } }),
    prisma.llmUsage.aggregate({ _sum: { cost_usd: true }, where: { created_at: { gte: monthStart } } }),
    prisma.llmUsage.groupBy({
      by: ['conversation_id'],
      where: { created_at: { gte: monthStart }, NOT: { conversation_id: { startsWith: MONITOR_CONVERSATION_PREFIX } } },
    }),
  ]);
  const todayUsd = Number(today._sum.cost_usd ?? 0);
  const monthUsd = Number(month._sum.cost_usd ?? 0);
  const budgetUsd = monthlyBudgetUsd();
  return {
    todayUsd,
    monthUsd,
    conversations: conversations.length,
    budgetUsd,
    percentOfBudget: (monthUsd / budgetUsd) * 100,
  };
}

export function usd(value: number): string {
  return `US$ ${value.toFixed(2).replace('.', ',')}`;
}

/** Texto do /custo, no contrato ternário. */
export async function formatCostReport(now: Date = new Date()): Promise<string> {
  const [s, m] = await Promise.all([getCostSummary(now), getMonitorCostSummary(now)]);
  const pct = Math.round(s.percentOfBudget);
  const next =
    s.percentOfBudget >= WARN_RATIO * 100
      ? `👉 Próximo passo: você já passou de ${Math.round(WARN_RATIO * 100)}% do teto. Se a API parar, eu sigo no modo simples; o teto se ajusta no Console da Anthropic.`
      : `👉 Próximo passo: nada a fazer. Aviso você se o mês passar de ${Math.round(WARN_RATIO * 100)}% do teto.`;
  return (
    `💰 Entendi: você quer ver o gasto do cérebro com Claude.\n\n` +
    `Hoje: ${usd(s.todayUsd)}\n` +
    `Este mês: ${usd(s.monthUsd)} (${pct}% do teto de ${usd(s.budgetUsd)})\n` +
    `Conversas no mês: ${s.conversations}\n` +
    `Monitor de preços (já incluído acima): hoje ${usd(m.todayUsd)}, mês ${usd(m.monthUsd)} de ${usd(m.budgetUsd)}, ` +
    `${m.runs} checagem(ns) e ${m.monthSearches} busca(s) na web\n\n` +
    next
  );
}

/** Mesmo horário de silêncio dos jobs do worker: 22:00 às 07:00 em São Paulo. */
export function isQuietHours(now: Date = new Date()): boolean {
  const hour = getHours(utcToZonedTime(now, TIMEZONE));
  return hour >= 22 || hour < 7;
}

/**
 * Avisa o dono uma única vez por mês quando o gasto passa de 80% do teto.
 * Em horário de silêncio não avisa nem marca: o aviso sai na próxima resposta fora dele.
 * Nunca derruba a resposta principal.
 */
export async function maybeWarnBudget(ownerId: string, now: Date = new Date()): Promise<boolean> {
  try {
    const { monthStart, nextMonthStart, monthKey } = periodStarts(now);
    const month = await prisma.llmUsage.aggregate({
      _sum: { cost_usd: true },
      where: { created_at: { gte: monthStart } },
    });
    const monthUsd = Number(month._sum.cost_usd ?? 0);
    const budgetUsd = monthlyBudgetUsd();
    if (monthUsd < WARN_RATIO * budgetUsd) return false;
    if (isQuietHours(now)) return false;

    const ttl = Math.max(60, Math.ceil((nextMonthStart.getTime() - now.getTime()) / 1000) + 86400);
    const marked = await redis.set(`llm:budget-warn:${monthKey}`, '1', 'EX', ttl, 'NX');
    if (marked !== 'OK') return false;

    const pct = Math.round((monthUsd / budgetUsd) * 100);
    await sendWhatsApp(
      ownerId,
      `⚠️ Entendi: o gasto do cérebro com Claude passou de ${Math.round(WARN_RATIO * 100)}% do teto.\n\n` +
        `Este mês: ${usd(monthUsd)} de ${usd(budgetUsd)} (${pct}%).\n\n` +
        `👉 Próximo passo: se o teto for atingido, a API para e eu sigo no modo simples. ` +
        `Para mudar o teto, ajuste no Console da Anthropic e em LLM_MONTHLY_BUDGET_USD. Use /custo para acompanhar.`
    );
    return true;
  } catch (err) {
    console.error('[llmUsage] aviso de teto falhou:', sanitizeError(err));
    return false;
  }
}
