import { promises as fs } from 'fs';
import path from 'path';
import {
  VaultPathError,
  assertWritablePath,
  isReadablePath,
  isTraversableDir,
  normalizeVaultPath,
} from './policy';

/**
 * Único ponto que toca o disco do cofre (issue #115). Toda leitura passa pela regra de
 * policy.ts e recusa links simbólicos em qualquer parte do caminho; toda escrita fica em
 * `_Elvis/`. Em produção a montagem do Docker já é somente leitura fora de `_Elvis`
 * (defesa em profundidade: a regra vale mesmo se a montagem estiver errada).
 */

export interface VaultNote {
  /** Caminho relativo ao cofre, normalizado em NFC. */
  path: string;
  absPath: string;
  size: number;
  mtimeMs: number;
}

export const DEFAULT_MAX_FILES = 20_000;

/**
 * Resolve um caminho relativo já normalizado para o caminho real no disco, segmento por segmento.
 * Aceita nomes gravados em NFD no disco (comparação em NFC). Recusa link simbólico em qualquer segmento.
 * Devolve null se algum segmento não existir.
 */
async function resolveSegments(root: string, normalized: string): Promise<string | null> {
  let current = root;
  for (const segment of normalized.split('/')) {
    let next = path.join(current, segment);
    let stat = await fs.lstat(next).catch(() => null);
    if (!stat) {
      const entries = await fs.readdir(current).catch(() => [] as string[]);
      const match = entries.find((e) => e.normalize('NFC') === segment);
      if (!match) return null;
      next = path.join(current, match);
      stat = await fs.lstat(next);
    }
    if (stat.isSymbolicLink()) throw new VaultPathError('links simbólicos não são seguidos');
    current = next;
  }
  return current;
}

async function assertInsideRoot(root: string, absPath: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  const real = await fs.realpath(absPath);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw new VaultPathError('caminho fora do cofre');
  }
}

/** Lista as notas que podem ser lidas, sem seguir links simbólicos. */
export async function listReadableNotes(root: string, maxFiles = DEFAULT_MAX_FILES): Promise<VaultNote[]> {
  const notes: VaultNote[] = [];
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: '' }];

  while (stack.length > 0 && notes.length < maxFiles) {
    const { abs, rel } = stack.pop()!;
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name.normalize('NFC');
      const childRel = rel ? `${rel}/${name}` : name;
      const childAbs = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (isTraversableDir(childRel)) stack.push({ abs: childAbs, rel: childRel });
      } else if (entry.isFile() && isReadablePath(childRel)) {
        const stat = await fs.lstat(childAbs).catch(() => null);
        if (stat && stat.isFile()) {
          notes.push({ path: childRel, absPath: childAbs, size: stat.size, mtimeMs: stat.mtimeMs });
          if (notes.length >= maxFiles) break;
        }
      }
    }
  }
  return notes.sort((a, b) => a.path.localeCompare(b.path));
}

export interface NoteContent {
  path: string;
  content: string;
  truncated: boolean;
}

/** Lê uma nota permitida. Recusa caminho fora da regra antes de abrir qualquer arquivo. */
export async function readNote(root: string, input: string, maxChars: number): Promise<NoteContent | null> {
  const normalized = normalizeVaultPath(input);
  if (!isReadablePath(normalized)) throw new VaultPathError('esta nota não pode ser lida pelo Elvis');
  const abs = await resolveSegments(root, normalized);
  if (!abs) return null;
  const stat = await fs.lstat(abs);
  if (!stat.isFile()) return null;
  await assertInsideRoot(root, abs);
  const raw = await fs.readFile(abs, 'utf8');
  return { path: normalized, content: raw.slice(0, maxChars), truncated: raw.length > maxChars };
}

/** Garante as pastas de um caminho de escrita (dentro de `_Elvis`), sem atravessar link simbólico. */
async function ensureElvisParent(root: string, normalized: string): Promise<string> {
  const segments = normalized.split('/');
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch(() => null);
    if (!stat) {
      await fs.mkdir(current);
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new VaultPathError(`${segment} não é uma pasta comum`);
    }
  }
  await assertInsideRoot(root, current);
  return path.join(current, segments[segments.length - 1]);
}

async function assertNotSymlink(abs: string): Promise<void> {
  const stat = await fs.lstat(abs).catch(() => null);
  if (stat?.isSymbolicLink()) throw new VaultPathError('links simbólicos não são seguidos');
}

/** Acrescenta texto ao fim de um arquivo de `_Elvis` (cria se não existir). Nunca muda o que já está lá. */
export async function appendElvisFile(root: string, input: string, text: string, header = ''): Promise<string> {
  const normalized = assertWritablePath(input);
  const abs = await ensureElvisParent(root, normalized);
  await assertNotSymlink(abs);
  const exists = await fs.lstat(abs).catch(() => null);
  await fs.appendFile(abs, (exists ? '' : header) + text, { encoding: 'utf8', flag: 'a' });
  return normalized;
}

/** Cria um arquivo novo em `_Elvis`. Falha com EEXIST se já existir (nunca sobrescreve). */
export async function createElvisFile(root: string, input: string, content: string): Promise<string> {
  const normalized = assertWritablePath(input);
  const abs = await ensureElvisParent(root, normalized);
  await fs.writeFile(abs, content, { encoding: 'utf8', flag: 'wx' });
  return normalized;
}

/** Substitui um arquivo de `_Elvis` de forma atômica (arquivo temporário + rename na mesma pasta). */
export async function replaceElvisFile(root: string, input: string, content: string): Promise<string> {
  const normalized = assertWritablePath(input);
  const abs = await ensureElvisParent(root, normalized);
  await assertNotSymlink(abs);
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  await fs.rename(tmp, abs);
  return normalized;
}

/** Nomes das subpastas diretas de uma pasta do cofre (sem links simbólicos). [] se não existir. */
export async function listSubfolders(root: string, relDir: string): Promise<string[]> {
  const abs = await resolveSegments(root, normalizeVaultPath(relDir)).catch(() => null);
  if (!abs) return [];
  const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name.normalize('NFC'));
}

/** O cofre parece sincronizado? Pasta existe e tem algo além de `_Elvis`. */
export async function vaultLooksConfigured(root: string | undefined): Promise<boolean> {
  if (!root) return false;
  const entries = await fs.readdir(root).catch(() => null);
  if (!entries) return false;
  return entries.some((e) => !e.startsWith('.') && e !== '_Elvis');
}
