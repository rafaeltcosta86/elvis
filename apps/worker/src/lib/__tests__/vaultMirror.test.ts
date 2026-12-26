import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { parseFrontmatter } from '@elvis/shared';
import { runVaultMirror, forbiddenPaths, mirrorConfigFromEnv, type MirrorDeps, type MirrorState } from '../vaultMirror';

// Repositório "remoto" é um repositório git local (sem rede, sem chave). Cofre falso, notas inventadas.

const NFD = (s: string) => s.normalize('NFD');
let base: string;
let vault: string;
let remote: string;
let env: NodeJS.ProcessEnv;
let deps: MirrorDeps & { sent: string[]; states: MirrorState[]; audits: string[]; quiet: boolean };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Duet', '-c', 'user.email=duet@test', ...args], { cwd, encoding: 'utf8' });
}

async function write(root: string, rel: string, content: string) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

/** Lista os arquivos do remoto (ramo main), como o Claude Duet veria. */
function remoteFiles(): string[] {
  const out = git(remote, '-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', 'main');
  return out.split('\n').filter(Boolean).map((p) => p.normalize('NFC')).sort();
}

/** Simula o Claude Duet: clona, escreve e faz push. */
async function duetPush(files: Record<string, string>) {
  const dir = path.join(base, `duet-${Math.random().toString(36).slice(2)}`);
  git(base, 'clone', '-q', remote, dir);
  for (const [rel, content] of Object.entries(files)) await write(dir, rel, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'resultado do duet');
  git(dir, 'push', '-q', 'origin', 'HEAD:main');
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'espelho-'));
  vault = path.join(base, 'vault');
  remote = path.join(base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  await write(vault, 'README.md', '# Convenções fictícias');
  await write(vault, 'Pessoal/viagem.md', 'nota fictícia');
  await write(vault, 'Pessoal/foto.png', 'png');
  await write(vault, 'Mckinsey/1. Geral/a.md', 'permitida');
  await write(vault, 'Mckinsey/Clientes/b.md', 'proibida');
  await write(vault, NFD('Mckinsey/Minha avaliação.md'), 'proibida');
  await write(vault, 'Mckinsey/Pasta Nova/c.md', 'proibida');
  await write(vault, 'McKinsey/d.md', 'proibida');
  await write(vault, '.obsidian/app.json', '{}');
  await write(
    vault,
    '_Elvis/fila/2026-12-26-planos.md',
    '---\nstatus: "pendente"\ntitulo: "Planos de celular"\ncriado_em: "2026-12-26T12:00:00-03:00"\nprazo: null\norigem: "whatsapp"\n---\n\n## Pedido do dono\n\ncomparar planos\n'
  );
  env = { VAULT_PATH: vault, VAULT_MIRROR_REPO: remote, VAULT_MIRROR_DIR: path.join(base, 'mirror', 'elvis-memoria'), PATH: process.env.PATH, HOME: base };
  const claimed = new Set<string>();
  deps = {
    sent: [],
    states: [],
    audits: [],
    quiet: false,
    notifyOwner: vi.fn(async (text: string) => {
      deps.sent.push(text);
    }),
    audit: vi.fn(async (action: string) => {
      deps.audits.push(action);
    }),
    claimOnce: vi.fn(async (key: string) => {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    }),
    release: vi.fn(async (key: string) => {
      claimed.delete(key);
    }),
    saveState: vi.fn(async (s: MirrorState) => {
      deps.states.push(s);
    }),
    isQuietHours: () => deps.quiet,
    now: () => new Date('2026-12-26T15:00:00Z'),
  };
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('espelho do cofre (AC6)', () => {
  it('envia só caminhos permitidos, inclusive para um repositório vazio', async () => {
    const state = await runVaultMirror(deps, env);
    expect(state).toMatchObject({ ok: true, pushed: true });
    expect(remoteFiles()).toEqual(
      ['README.md', 'Mckinsey/1. Geral/a.md', 'Pessoal/viagem.md', '_Elvis/README.md', '_Elvis/fila/2026-12-26-planos.md'].sort()
    );
  });

  it('apaga do espelho o que saiu do cofre e o que alguém pôs fora da regra', async () => {
    await runVaultMirror(deps, env);
    await fs.rm(path.join(vault, 'Pessoal/viagem.md'));
    await duetPush({ 'Mckinsey/Clientes/vazou.md': 'não deveria estar aqui', '_Elvis/duet/script.sh': 'echo' });
    const state = await runVaultMirror(deps, env);
    expect(state.ok).toBe(true);
    expect(remoteFiles()).not.toContain('Pessoal/viagem.md');
    expect(remoteFiles()).not.toContain('Mckinsey/Clientes/vazou.md');
    expect(remoteFiles()).not.toContain('_Elvis/duet/script.sh');
  });

  it('traz só _Elvis/duet de volta, avisa uma vez e marca a fila como feita', async () => {
    await runVaultMirror(deps, env);
    await duetPush({
      '_Elvis/duet/2026-12-26-planos.md':
        '---\nfila: 2026-12-26-planos.md\nresumo: "O plano B sai mais barato para dois chips."\n---\n\n# Comparação\n\ntexto longo fictício\n',
      'Pessoal/viagem.md': 'o Duet tentou editar fora de _Elvis/duet',
      'Pessoal/novo.md': 'nota criada pelo Duet fora da pasta dele',
    });

    await runVaultMirror(deps, env);
    expect(await fs.readFile(path.join(vault, '_Elvis/duet/2026-12-26-planos.md'), 'utf8')).toContain('plano B');
    expect(await fs.readFile(path.join(vault, 'Pessoal/viagem.md'), 'utf8')).toBe('nota fictícia');
    await expect(fs.access(path.join(vault, 'Pessoal/novo.md'))).rejects.toThrow();

    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]).toContain('Planos de celular');
    expect(deps.sent[0]).toContain('O plano B sai mais barato');
    expect(deps.sent[0]).toMatch(/Entendi:[\s\S]*Feito:[\s\S]*Próximo passo:/);
    expect(deps.audits).toContain('duet.result_notified');

    const queue = parseFrontmatter(await fs.readFile(path.join(vault, '_Elvis/fila/2026-12-26-planos.md'), 'utf8'));
    expect(queue.data).toMatchObject({ status: 'feito', resultado: '_Elvis/duet/2026-12-26-planos.md' });
    expect(queue.body).toContain('comparar planos');

    // Rodar de novo não repete o aviso, e o espelho devolve ao remoto o cofre como está.
    await runVaultMirror(deps, env);
    expect(deps.sent).toHaveLength(1);
    expect(git(remote, 'show', 'main:Pessoal/viagem.md')).toBe('nota fictícia');
    expect(remoteFiles()).not.toContain('Pessoal/novo.md');
  });

  it('no horário de silêncio guarda o aviso para a próxima execução', async () => {
    await runVaultMirror(deps, env);
    await duetPush({ '_Elvis/duet/2026-12-26-planos.md': '---\nfila: 2026-12-26-planos.md\n---\nresultado' });
    deps.quiet = true;
    await runVaultMirror(deps, env);
    expect(deps.sent).toHaveLength(0);
    deps.quiet = false;
    await runVaultMirror(deps, env);
    expect(deps.sent).toHaveLength(1);
  });

  it('se o WhatsApp falhar, tenta de novo depois e não marca como feito', async () => {
    await runVaultMirror(deps, env);
    await duetPush({ '_Elvis/duet/2026-12-26-planos.md': '---\nfila: 2026-12-26-planos.md\n---\nresultado' });
    (deps.notifyOwner as any).mockRejectedValueOnce(new Error('gateway fora'));
    await runVaultMirror(deps, env);
    expect(parseFrontmatter(await fs.readFile(path.join(vault, '_Elvis/fila/2026-12-26-planos.md'), 'utf8')).data.status).toBe('pendente');
    await runVaultMirror(deps, env);
    expect(deps.sent).toHaveLength(1);
  });

  it('a conferência final aponta qualquer caminho fora da regra', () => {
    expect(forbiddenPaths(['README.md', 'Mckinsey/1. Geral/a.md', 'Mckinsey/Clientes/b.md', NFD('Mckinsey/Minha avaliação.md'), 'x.png'])).toEqual([
      'Mckinsey/Clientes/b.md',
      NFD('Mckinsey/Minha avaliação.md'),
      'x.png',
    ]);
  });
});

describe('sem configuração (AC7)', () => {
  it('sem repositório ou chave: estado acionável, nenhuma exceção', async () => {
    const state = await runVaultMirror(deps, { VAULT_PATH: vault });
    expect(state).toMatchObject({ ok: false });
    expect(state.message).toContain('Espelho para o Claude Duet não configurado');
    expect(mirrorConfigFromEnv({ VAULT_PATH: vault, VAULT_MIRROR_REPO: 'git@github.com:x/y.git' }).missing).toEqual(['VAULT_MIRROR_KEY_PATH']);
  });

  it('chave apontada mas ausente no servidor: não configurado', async () => {
    const state = await runVaultMirror(deps, { ...env, VAULT_MIRROR_REPO: 'git@github.com:x/y.git', VAULT_MIRROR_KEY_PATH: path.join(base, 'sem-chave') });
    expect(state.message).toContain('a chave do repositório não está no servidor');
  });

  it('cofre ainda não sincronizado: espera, sem tocar no repositório', async () => {
    const empty = path.join(base, 'vazio');
    await fs.mkdir(empty);
    const state = await runVaultMirror(deps, { ...env, VAULT_PATH: empty });
    expect(state.message).toContain('Cofre do Obsidian não configurado no servidor');
    expect(remoteFiles.bind(null)).toThrow();
  });
});
