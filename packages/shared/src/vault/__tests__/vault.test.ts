import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  normalizeVaultPath,
  isReadablePath,
  assertWritablePath,
  mckinseyFoldersMissingExclusion,
  parseExcludedFolders,
} from '../policy';
import {
  listReadableNotes,
  readNote,
  appendElvisFile,
  createElvisFile,
  replaceElvisFile,
  vaultLooksConfigured,
} from '../fsVault';
import { parseFrontmatter, serializeFrontmatter } from '../frontmatter';
import { getVaultHealth } from '../status';

// Todas as notas aqui são fictícias. Nenhum conteúdo do cofre real entra neste repositório.

const NFD = (s: string) => s.normalize('NFD');

async function write(root: string, rel: string, content = 'nota fictícia') {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

describe('policy: regra de inclusão da McKinsey (AC2)', () => {
  const allowed = ['Mckinsey/1. Geral/a.md', 'Mckinsey/1. Geral/sub/b.md', 'Pessoal/x.md', '_Elvis/notas/2026-12.md', 'README.md'];
  const denied = [
    'Mckinsey/Clientes/b.md',
    'Mckinsey/Minha avaliação.md',
    'Mckinsey/Pasta Nova/c.md',
    'McKinsey/d.md',
    'MCKINSEY/1. Geral/e.md',
    'mckinsey/1. Geral/e.md',
    'Mckinsey/1. geral/f.md',
    'Mckinsey/1. Geral', // pasta, não nota
    'Pessoal/foto.png',
    '.obsidian/app.json',
    'Pessoal/.oculto.md',
    '../fora.md',
    'Pessoal/../../fora.md',
    '/etc/passwd',
    'C:/x.md',
    '~/x.md',
    '',
  ];

  it.each(allowed)('permite %s', (p) => expect(isReadablePath(p)).toBe(true));
  it.each(denied)('recusa %s', (p) => expect(isReadablePath(p)).toBe(false));

  it('trata NFD como NFC (acentos gravados pelo macOS)', () => {
    expect(isReadablePath(NFD('Mckinsey/Minha avaliação.md'))).toBe(false);
    expect(isReadablePath(NFD('Estudo-Bíblico/Gênesis.md'))).toBe(true);
    expect(normalizeVaultPath(NFD('Pessoal/ação.md'))).toBe('Pessoal/ação.md'.normalize('NFC'));
  });

  it('escrita só em _Elvis e só .md', () => {
    expect(assertWritablePath('_Elvis/fila/x.md')).toBe('_Elvis/fila/x.md');
    expect(() => assertWritablePath('Pessoal/x.md')).toThrow();
    expect(() => assertWritablePath('_Elvis/../Pessoal/x.md')).toThrow();
    expect(() => assertWritablePath('_Elvis/x.sh')).toThrow();
    expect(() => assertWritablePath('_elvis/x.md')).toThrow();
    expect(() => assertWritablePath('_Elvis')).toThrow();
  });

  it('aponta subpastas da McKinsey sem exclusão no Sync', () => {
    const excluded = parseExcludedFolders('Mckinsey/Avaliações, Mckinsey/Clientes');
    const missing = mckinseyFoldersMissingExclusion(
      ['1. Geral', NFD('Avaliações'), 'Clientes', 'Pasta Nova', '.trash'],
      excluded
    );
    expect(missing).toEqual(['Pasta Nova']);
  });
});

describe('fsVault com cofre falso', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cofre-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fora-'));
    await write(root, 'README.md', '# Convenções fictícias');
    await write(root, 'Mckinsey/1. Geral/a.md', 'permitida');
    await write(root, 'Mckinsey/Clientes/b.md', 'proibida');
    await write(root, NFD('Mckinsey/Minha avaliação.md'), 'proibida');
    await write(root, 'Mckinsey/Pasta Nova/c.md', 'proibida');
    await write(root, 'McKinsey/d.md', 'proibida');
    await write(root, NFD('Estudo-Bíblico/Gênesis.md'), 'permitida nfd');
    await write(root, '.obsidian/app.json', '{}');
    await write(outside, 'segredo.md', 'fora do cofre');
    await fs.symlink(path.join(outside, 'segredo.md'), path.join(root, 'Pessoal-link.md'));
    await fs.symlink(outside, path.join(root, 'PastaLink'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('lista só as notas permitidas, sem seguir links simbólicos', async () => {
    const notes = await listReadableNotes(root);
    expect(notes.map((n) => n.path)).toEqual(
      ['Estudo-Bíblico/Gênesis.md', 'Mckinsey/1. Geral/a.md', 'README.md'].map((p) => p.normalize('NFC')).sort((a, b) => a.localeCompare(b))
    );
  });

  it('lê nota permitida, inclusive pedida em NFC quando o disco tem NFD', async () => {
    const note = await readNote(root, 'Estudo-Bíblico/Gênesis.md', 1000);
    expect(note?.content).toBe('permitida nfd');
  });

  it('recusa antes de abrir: McKinsey fora de 1. Geral, .., absoluto e link simbólico', async () => {
    for (const p of ['Mckinsey/Clientes/b.md', 'Mckinsey/Minha avaliação.md', 'McKinsey/d.md', '../x.md', '/etc/passwd']) {
      await expect(readNote(root, p, 1000)).rejects.toThrow();
    }
    await expect(readNote(root, 'Pessoal-link.md', 1000)).rejects.toThrow(/simbólicos/);
    await expect(readNote(root, 'PastaLink/segredo.md', 1000)).rejects.toThrow(/simbólicos/);
  });

  it('corta nota longa e avisa', async () => {
    await write(root, 'Longa.md', 'x'.repeat(50));
    const note = await readNote(root, 'Longa.md', 10);
    expect(note).toMatchObject({ content: 'x'.repeat(10), truncated: true });
  });

  it('acrescenta sem mudar o que existe e cria arquivo novo sem sobrescrever', async () => {
    await appendElvisFile(root, '_Elvis/notas/2026-12.md', '- linha 1\n', '# Notas\n\n');
    await appendElvisFile(root, '_Elvis/notas/2026-12.md', '- linha 2\n', '# Notas\n\n');
    expect(await fs.readFile(path.join(root, '_Elvis/notas/2026-12.md'), 'utf8')).toBe('# Notas\n\n- linha 1\n- linha 2\n');

    await createElvisFile(root, '_Elvis/fila/t.md', 'um');
    await expect(createElvisFile(root, '_Elvis/fila/t.md', 'dois')).rejects.toMatchObject({ code: 'EEXIST' });
    await replaceElvisFile(root, '_Elvis/fila/t.md', 'três');
    expect(await fs.readFile(path.join(root, '_Elvis/fila/t.md'), 'utf8')).toBe('três');
  });

  it('não escreve fora de _Elvis nem atravessa link simbólico dentro dele', async () => {
    await expect(appendElvisFile(root, 'README.md', 'x')).rejects.toThrow();
    await fs.mkdir(path.join(root, '_Elvis'), { recursive: true });
    await fs.symlink(outside, path.join(root, '_Elvis', 'fila'));
    await expect(createElvisFile(root, '_Elvis/fila/x.md', 'x')).rejects.toThrow();
    await expect(fs.access(path.join(outside, 'x.md'))).rejects.toThrow();
  });

  it('cofre vazio ou só com _Elvis conta como não configurado (AC7)', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'vazio-'));
    await fs.mkdir(path.join(empty, '_Elvis'));
    expect(await vaultLooksConfigured(empty)).toBe(false);
    expect(await vaultLooksConfigured(undefined)).toBe(false);
    expect(await vaultLooksConfigured(path.join(empty, 'nao-existe'))).toBe(false);
    expect(await vaultLooksConfigured(root)).toBe(true);
    await fs.rm(empty, { recursive: true, force: true });
  });

  it('saúde: sincronização atrasada e subpasta da McKinsey sem exclusão (AC2, AC8)', async () => {
    const state = await fs.mkdtemp(path.join(os.tmpdir(), 'estado-'));
    const now = new Date('2026-12-26T12:00:00Z');
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), '2026-12-26T04:00:00Z\n');
    const health = await getVaultHealth(
      { vaultPath: root, syncStateDir: state, excludedFolders: 'Mckinsey/Clientes' },
      now
    );
    expect(health.configured).toBe(true);
    expect(health.syncStale).toBe(true);
    expect(health.lastSyncAt?.toISOString()).toBe('2026-12-26T04:00:00.000Z');
    expect(health.mckinseyMissingExclusion).toEqual(['Pasta Nova']);

    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), '2026-12-26T11:30:00Z');
    expect((await getVaultHealth({ vaultPath: root, syncStateDir: state }, now)).syncStale).toBe(false);
    await fs.rm(state, { recursive: true, force: true });
  });
});

describe('frontmatter', () => {
  it('ida e volta com valores entre aspas e quebra de linha removida', () => {
    const text = serializeFrontmatter({ status: 'pendente', titulo: 'a: b\n"c"', prazo: null }, 'corpo\n');
    const parsed = parseFrontmatter(text);
    expect(parsed.data).toEqual({ status: 'pendente', titulo: 'a: b "c"', prazo: null });
    expect(parsed.body).toBe('corpo\n');
  });

  it('lê valores sem aspas e arquivo sem frontmatter', () => {
    expect(parseFrontmatter('---\nfila: 2026-12-26-x.md\nresumo: oi\n---\ntexto').data).toEqual({
      fila: '2026-12-26-x.md',
      resumo: 'oi',
    });
    expect(parseFrontmatter('só texto')).toEqual({ data: {}, body: 'só texto' });
  });
});
