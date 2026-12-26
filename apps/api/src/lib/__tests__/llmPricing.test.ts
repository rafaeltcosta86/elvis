import { describe, it, expect } from 'vitest';
import { computeCostUsd, priceFor, MODEL_PRICES, DEFAULT_LLM_MODEL } from '../llmPricing';

describe('llmPricing', () => {
  it('AC8: custo de uma resposta do Sonnet 5.6 com cache', () => {
    const cost = computeCostUsd('claude-sonnet-5-6', {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 200,
      cache_read_input_tokens: 3000,
    });
    // 2/M×1000 + 10/M×500 + 2,50/M×200 + 0,10/M×3000
    expect(cost).toBe(0.0078);
  });

  it('trata contadores de cache nulos como zero', () => {
    expect(
      computeCostUsd('claude-sonnet-5-6', {
        input_tokens: 1_000_000,
        output_tokens: 0,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
      })
    ).toBe(2);
  });

  it('modelos do fallback do servidor têm preço próprio', () => {
    expect(MODEL_PRICES['claude-sonnet-5-5']).toBeDefined();
    expect(MODEL_PRICES['claude-sonnet-5']).toBeDefined();
  });

  it('modelo desconhecido usa o preço do modelo padrão', () => {
    expect(priceFor('modelo-desconhecido')).toEqual(MODEL_PRICES[DEFAULT_LLM_MODEL]);
  });
});
