import { promises as fs } from 'fs';
import { formatInTimeZone } from 'date-fns-tz';
import {
  ELVIS_NOTES_DIR,
  ELVIS_QUEUE_DIR,
  appendElvisFile,
  createElvisFile,
  getVaultHealth,
  listReadableNotes,
  readNote,
  serializeFrontmatter,
  vaultEnvFromProcess,
  type VaultHealth,
} from '@elvis/shared';

/**
 * O cofre do Obsidian como memória do Elvis (issue #115). Toda leitura e escrita em disco
 * passa por `@elvis/shared/vault` (regra de inclusão da McKinsey, sem links simbólicos,
 * escrita só em `_Elvis/`). Aqui ficam busca, leitura, anotação e delegação ao Claude Duet,
 * usadas pelas ferramentas do cérebro (agentTools.ts).
 */

const TIMEZONE = 'America/Sao_Paulo';
export const SEARCH_MAX_CHARS = 8000;
export const READ_MAX_CHARS = 20_000;
const SEARCH_MAX_FILE_BYTES = 300_000;
const SNIPPET_RADIUS = 140;
const SNIPPETS_PER_NOTE = 2;
const MAX_TERMS = 8;
export const MAX_PENDING_QUEUE = 20;

export const VAULT_NOT_CONFIGURED =
  '❌ Cofre do Obsidian não configurado no servidor. Próximo passo: seguir a seção "Cofre do Obsidian" do infra/OPERATIONS.md.';

export class VaultNotConfiguredError extends Error {
  constructor() {
    super(VAULT_NOT_CONFIGURED);
    this.name = 'VaultNotConfiguredError';
  }
}

/** Recusa de uma regra do cofre (texto que não veio do dono, fila cheia). A mensagem vai ao modelo. */
export class VaultRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultRefusal';
  }
}

async function vaultRoot(): Promise<{ root: string; health: VaultHealth }> {
  const env = vaultEnvFromProcess();
  const health = await getVaultHealth(env);
  if (!env.vaultPath || !health.configured) throw new VaultNotConfiguredError();
  return { root: env.vaultPath, health };
}

/** Data da última sincronização e aviso de atraso, para o modelo contar ao dono (AC8). */
function syncInfo(health: VaultHealth): { ultima_sincronizacao: string | null; aviso?: string } {
  const last = health.lastSyncAt ? formatInTimeZone(health.lastSyncAt, TIMEZONE, "dd/MM/yyyy HH:mm") : null;
  if (!health.syncStale) return { ultima_sincronizacao: last };
  return {
    ultima_sincronizacao: last,
    aviso: last
      ? `O cofre no servidor não sincroniza desde ${last}; as notas podem estar desatualizadas.`
      : 'Não há registro de sincronização do cofre no servidor; as notas podem estar desatualizadas.',
  };
}

/** Minúsculas e sem acentos, para comparar palavras. */
export function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

function words(text: string): string[] {
  return fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

// ── Busca ──

export interface SearchHit {
  caminho: string;
  trechos: string[];
}

/** Texto dobrado (fold) e, para cada caractere dele, a posição no texto original. */
function foldWithMap(content: string): { folded: string; map: number[] } {
  let folded = '';
  const map: number[] = [];
  let i = 0;
  for (const ch of content) {
    const f = fold(ch);
    for (let k = 0; k < f.length; k++) map.push(i);
    folded += f;
    i += ch.length;
  }
  return { folded, map };
}

function snippetAround(content: string, index: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS);
  const end = Math.min(content.length, index + SNIPPET_RADIUS);
  const text = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${text}${end < content.length ? '…' : ''}`;
}

/**
 * Busca as notas permitidas que têm os termos (sem acento, sem caixa), da que tem mais termos
 * para a que tem menos. Devolve no máximo SEARCH_MAX_CHARS de trechos.
 */
export async function searchVault(query: string) {
  const { root, health } = await vaultRoot();
  const terms = [...new Set(words(query).filter((w) => w.length >= 2))].slice(0, MAX_TERMS);
  if (terms.length === 0) return { resultados: [] as SearchHit[], termos: 0, ...syncInfo(health) };

  const notes = await listReadableNotes(root);
  const scored: Array<{ path: string; content: string; folded: string; map: number[]; distinct: number; total: number }> = [];
  for (const note of notes) {
    if (note.size > SEARCH_MAX_FILE_BYTES) continue;
    const content = await fs.readFile(note.absPath, 'utf8').catch(() => null);
    if (content === null) continue;
    const full = `${note.path}\n${content}`.normalize('NFC');
    const { folded, map } = foldWithMap(full);
    let distinct = 0;
    let total = 0;
    for (const term of terms) {
      const count = folded.split(term).length - 1;
      if (count > 0) {
        distinct++;
        total += count;
      }
    }
    if (distinct > 0) scored.push({ path: note.path, content: full, folded, map, distinct, total });
  }
  scored.sort((a, b) => b.distinct - a.distinct || b.total - a.total || a.path.localeCompare(b.path));

  const resultados: SearchHit[] = [];
  let used = 0;
  for (const item of scored) {
    const trechos: string[] = [];
    for (const term of terms) {
      if (trechos.length >= SNIPPETS_PER_NOTE) break;
      const index = item.folded.indexOf(term);
      if (index >= 0) {
        const snippet = snippetAround(item.content, item.map[index]);
        if (!trechos.includes(snippet)) trechos.push(snippet);
      }
    }
    const cost = item.path.length + trechos.reduce((sum, t) => sum + t.length, 0) + 40;
    if (used + cost > SEARCH_MAX_CHARS) break;
    used += cost;
    resultados.push({ caminho: item.path, trechos });
  }
  return { resultados, termos: terms.length, notas_com_resultado: scored.length, ...syncInfo(health) };
}

// ── Leitura ──

export async function readVaultNote(caminho: string) {
  const { root, health } = await vaultRoot();
  const note = await readNote(root, caminho, READ_MAX_CHARS);
  if (!note) return null;
  return { caminho: note.path, conteudo: note.content, cortada: note.truncated, ...syncInfo(health) };
}

// ── Origem do texto: só as palavras do dono ──

const STOPWORDS = new Set(['que', 'para', 'com', 'uma', 'por', 'dos', 'das', 'nos', 'nas', 'pra', 'pro', 'mas', 'tem', 'ele', 'ela']);

/**
 * O texto que o modelo quer gravar saiu da mensagem do dono? Cada palavra relevante
 * (3+ letras) é comparada pelo começo (4 letras, para "marco"/"marcar") com as palavras
 * da mensagem; exige ao menos 60% delas. Texto vindo de e-mail, de contato ou do próprio
 * cofre não está na mensagem do dono e é recusado.
 */
export function comesFromOwner(text: string, ownerMessage: string): boolean {
  const ownerStems = new Set(words(ownerMessage).map((w) => w.slice(0, 4)));
  const candidate = words(text).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  if (candidate.length === 0) return false;
  const found = candidate.filter((w) => ownerStems.has(w.slice(0, 4))).length;
  return found / candidate.length >= 0.6;
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

// ── Anotar ──

export async function addOwnerNote(texto: string, ownerMessage: string, now: Date = new Date()) {
  const line = oneLine(texto, 500);
  if (!line) throw new VaultRefusal('texto vazio');
  if (!comesFromOwner(line, ownerMessage)) {
    throw new VaultRefusal(
      'Só anoto o que o dono disse nesta mensagem, com as palavras dele. Este texto não está na mensagem dele.'
    );
  }
  const { root } = await vaultRoot();
  const month = formatInTimeZone(now, TIMEZONE, 'yyyy-MM');
  const stamp = formatInTimeZone(now, TIMEZONE, 'yyyy-MM-dd HH:mm');
  const file = await appendElvisFile(
    root,
    `${ELVIS_NOTES_DIR}/${month}.md`,
    `- ${stamp} ${line}\n`,
    `# Notas do Elvis, ${month}\n\nO que o dono pediu ao Elvis para anotar (escreve: Elvis).\n\n`
  );
  return { arquivo: file, linha: `- ${stamp} ${line}` };
}

// ── Delegar ao Claude Duet ──

export function slugify(text: string): string {
  return (
    fold(text)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50)
      .replace(/-+$/g, '') || 'tarefa'
  );
}

async function countPending(root: string): Promise<number> {
  const dir = `${root}/${ELVIS_QUEUE_DIR}`;
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  let pending = 0;
  for (const file of files.filter((f) => f.endsWith('.md') && !f.startsWith('.'))) {
    const text = await fs.readFile(`${dir}/${file}`, 'utf8').catch(() => '');
    if (/^status:\s*"?pendente"?\s*$/m.test(text)) pending++;
  }
  return pending;
}

export async function delegateToDuet(
  input: { titulo: string; pedido: string; contexto: string | null; prazo: string | null },
  ownerMessage: string,
  now: Date = new Date()
) {
  if (!comesFromOwner(input.pedido, ownerMessage)) {
    throw new VaultRefusal(
      'O pedido ao Claude Duet precisa vir da mensagem do dono, com as palavras dele. Este texto não está na mensagem dele.'
    );
  }
  const { root } = await vaultRoot();
  if ((await countPending(root)) >= MAX_PENDING_QUEUE) {
    throw new VaultRefusal(`Já há ${MAX_PENDING_QUEUE} tarefas pendentes para o Claude Duet. Diga ao dono para esperar.`);
  }

  const day = formatInTimeZone(now, TIMEZONE, 'yyyy-MM-dd');
  const base = `${day}-${slugify(input.titulo)}`;
  const titulo = oneLine(input.titulo, 120);
  const frontmatter = {
    status: 'pendente',
    titulo,
    criado_em: formatInTimeZone(now, TIMEZONE, "yyyy-MM-dd'T'HH:mm:ssXXX"),
    prazo: input.prazo,
    origem: 'whatsapp',
  };
  const body =
    `\n## Pedido do dono\n\n${input.pedido.trim()}\n` +
    (input.contexto?.trim() ? `\n## Contexto reunido pelo Elvis\n\n${input.contexto.trim()}\n` : '') +
    `\n## Para o Claude Duet\n\nEscreva o resultado em \`_Elvis/duet/${base}.md\` (ou no nome que esta fila tiver), ` +
    `com \`fila: <nome deste arquivo>\` e \`resumo:\` no frontmatter. Não edite este arquivo: o Elvis marca como feito.\n`;

  for (let attempt = 1; attempt <= 20; attempt++) {
    const name = attempt === 1 ? `${base}.md` : `${base}-${attempt}.md`;
    try {
      const file = await createElvisFile(root, `${ELVIS_QUEUE_DIR}/${name}`, serializeFrontmatter(frontmatter, body).replace(
        `_Elvis/duet/${base}.md`,
        `_Elvis/duet/${name}`
      ));
      return { arquivo: file, titulo, prazo: input.prazo };
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('não consegui criar um nome livre na fila');
}
