/**
 * Preços da API da Anthropic em US$ por milhão de tokens (tabela pública, dez/2026).
 * Único lugar com preços: ao trocar de modelo ou se a Anthropic mudar o preço, mude aqui.
 * cacheWrite = escrita de cache de 5 min (1,25× a entrada); cacheRead = leitura de cache.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

export const DEFAULT_LLM_MODEL = 'claude-sonnet-5-6';

export const MODEL_PRICES: Record<string, ModelPrice> = {
  // Modelo principal (decisão do dono, issue #114)
  'claude-sonnet-5-6': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  // Modelos para onde o fallback do servidor pode mandar uma resposta recusada
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
};

/** Busca na web da API (ferramenta web_search): US$ 10 por 1.000 buscas. A leitura de página (web_fetch) só cobra tokens. */
export const WEB_SEARCH_USD_PER_REQUEST = 0.01;

export interface UsageCounts {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null; web_fetch_requests?: number | null } | null;
}

/** Preço do modelo; modelo desconhecido usa o do modelo padrão (melhor estimar do que não contar). */
export function priceFor(model: string): ModelPrice {
  return MODEL_PRICES[model] ?? MODEL_PRICES[DEFAULT_LLM_MODEL];
}

/** Custo em US$ de uma resposta, arredondado a 6 casas (o mesmo da coluna cost_usd). */
export function computeCostUsd(model: string, usage: UsageCounts): number {
  const p = priceFor(model);
  const raw =
    (usage.input_tokens * p.input +
      usage.output_tokens * p.output +
      (usage.cache_creation_input_tokens ?? 0) * p.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * p.cacheRead) /
      1_000_000 +
    (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD_PER_REQUEST;
  return Math.round(raw * 1_000_000) / 1_000_000;
}
