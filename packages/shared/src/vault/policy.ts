/**
 * Regra do que o Elvis pode ler e escrever no cofre do Obsidian (issue #115).
 *
 * Funções puras, sem acesso a disco: decidem só pelo caminho relativo à raiz do cofre.
 * O acesso a disco (links simbólicos, caminho real) fica em fsVault.ts.
 *
 * Leitura por INCLUSÃO na pasta da McKinsey: tudo fora de `Mckinsey/` pode ser lido;
 * dentro dela, só `Mckinsey/1. Geral/**`. Nota solta na raiz da `Mckinsey`, subpasta nova
 * ou a mesma pasta com outra caixa (`McKinsey/`, `MCKINSEY/`) ficam de fora por padrão.
 *
 * Escrita: só arquivos `.md` dentro de `_Elvis/`.
 */

export const ELVIS_DIR = '_Elvis';
export const MCKINSEY_DIR = 'Mckinsey';
export const MCKINSEY_ALLOWED_SUBDIR = '1. Geral';

/** Pastas de `_Elvis` e quem escreve nelas (um escritor por pasta). */
export const ELVIS_NOTES_DIR = `${ELVIS_DIR}/notas`;
export const ELVIS_QUEUE_DIR = `${ELVIS_DIR}/fila`;
export const ELVIS_DUET_DIR = `${ELVIS_DIR}/duet`;

const MAX_PATH_LENGTH = 1024;

export class VaultPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultPathError';
  }
}

/**
 * Normaliza um caminho relativo do cofre: NFC (o macOS grava acentos em NFD),
 * barras normais, sem barra no início ou no fim, sem segmentos vazios ou `.`.
 * Recusa caminho absoluto, `..`, caractere nulo e segmentos ocultos (`.obsidian`, `.git`, `.trash`).
 */
export function normalizeVaultPath(input: string): string {
  if (typeof input !== 'string' || input.length === 0) throw new VaultPathError('caminho vazio');
  if (input.length > MAX_PATH_LENGTH) throw new VaultPathError('caminho longo demais');
  if (input.includes('\0')) throw new VaultPathError('caminho com caractere nulo');

  const unified = input.normalize('NFC').replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[a-zA-Z]:/.test(unified) || unified.startsWith('~')) {
    throw new VaultPathError('caminho absoluto não é aceito; use o caminho relativo ao cofre');
  }

  const segments = unified.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) throw new VaultPathError('caminho vazio');
  for (const seg of segments) {
    if (seg === '..') throw new VaultPathError('caminho com ".." não é aceito');
    if (seg.startsWith('.')) throw new VaultPathError('pastas e arquivos ocultos não são lidos');
  }
  return segments.join('/');
}

function isMarkdown(path: string): boolean {
  return path.toLowerCase().endsWith('.md');
}

/** O caminho já normalizado está dentro da pasta da McKinsey (qualquer caixa)? */
export function isUnderMckinsey(normalized: string): boolean {
  const first = normalized.split('/')[0];
  return first.toLowerCase() === MCKINSEY_DIR.toLowerCase();
}

/**
 * Regra de inclusão da McKinsey para um caminho normalizado (arquivo ou pasta).
 * Fora da McKinsey: permitido. Dentro: só `Mckinsey/1. Geral/<algo>`, com essa grafia exata.
 */
export function passesMckinseyRule(normalized: string): boolean {
  if (!isUnderMckinsey(normalized)) return true;
  const segments = normalized.split('/');
  return segments[0] === MCKINSEY_DIR && segments[1] === MCKINSEY_ALLOWED_SUBDIR && segments.length >= 3;
}

/** Pode ser lido pelo Elvis e ir para o espelho? Só nota `.md` que passa na regra da McKinsey. */
export function isReadablePath(input: string): boolean {
  let normalized: string;
  try {
    normalized = normalizeVaultPath(input);
  } catch {
    return false;
  }
  return isMarkdown(normalized) && passesMckinseyRule(normalized);
}

/** Pasta (não arquivo) que vale a pena percorrer ao listar o cofre. */
export function isTraversableDir(input: string): boolean {
  let normalized: string;
  try {
    normalized = normalizeVaultPath(input);
  } catch {
    return false;
  }
  if (!isUnderMckinsey(normalized)) return true;
  const segments = normalized.split('/');
  if (segments.length === 1) return segments[0] === MCKINSEY_DIR; // entra só para chegar em "1. Geral"
  return segments[0] === MCKINSEY_DIR && segments[1] === MCKINSEY_ALLOWED_SUBDIR;
}

/** Pode ser escrito pelo Elvis? Só `.md` dentro de `_Elvis/`. Devolve o caminho normalizado. */
export function assertWritablePath(input: string): string {
  const normalized = normalizeVaultPath(input);
  const segments = normalized.split('/');
  if (segments[0] !== ELVIS_DIR || segments.length < 2) {
    throw new VaultPathError(`o Elvis só escreve dentro de ${ELVIS_DIR}/`);
  }
  if (!isMarkdown(normalized)) throw new VaultPathError('o Elvis só escreve notas .md');
  return normalized;
}

/**
 * Subpastas da McKinsey que existem no disco e não estão na exclusão do Obsidian Sync
 * (nem são `1. Geral`). O código já não as lê; a lista serve para avisar o dono de que
 * elas estão descendo para a VPS.
 */
export function mckinseyFoldersMissingExclusion(subfoldersOnDisk: string[], excludedFolders: string[]): string[] {
  const excluded = new Set(excludedFolders.map((f) => f.normalize('NFC').replace(/\/+$/, '').trim()).filter(Boolean));
  return subfoldersOnDisk
    .map((name) => name.normalize('NFC'))
    .filter((name) => !name.startsWith('.') && name !== MCKINSEY_ALLOWED_SUBDIR)
    .filter((name) => !excluded.has(`${MCKINSEY_DIR}/${name}`) && !excluded.has(MCKINSEY_DIR))
    .sort();
}

/** Lê a lista de exclusões no mesmo formato do `ob sync-config --excluded-folders` (vírgulas). */
export function parseExcludedFolders(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((f) => f.trim())
    .filter(Boolean);
}
