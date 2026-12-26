import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../redis', () => ({ default: { get: vi.fn() } }));

import redis from '../redis';
import { formatVaultStatus, getVaultStatus } from '../vaultStatus';

// Cofre falso; nomes inventados.
let root: string;
let state: string;

beforeEach(async () => {
  vi.clearAllMocks();
  (redis.get as any).mockResolvedValue(null);
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cofre-status-'));
  state = await fs.mkdtemp(path.join(os.tmpdir(), 'estado-status-'));
  await fs.mkdir(path.join(root, 'Mckinsey', '1. Geral'), { recursive: true });
  await fs.mkdir(path.join(root, 'Mckinsey', 'Clientes'), { recursive: true });
  await fs.mkdir(path.join(root, 'Mckinsey', 'Pasta Nova'), { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), 'x');
  process.env.VAULT_PATH = root;
  process.env.VAULT_SYNC_STATE_DIR = state;
  process.env.VAULT_EXCLUDED_FOLDERS = 'Mckinsey/Clientes';
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(state, { recursive: true, force: true });
  delete process.env.VAULT_PATH;
  delete process.env.VAULT_SYNC_STATE_DIR;
  delete process.env.VAULT_EXCLUDED_FOLDERS;
  delete process.env.VAULT_MIRROR_REPO;
});

describe('/status do cofre', () => {
  it('AC8: mostra o atraso da sincronização e o erro gravado pelo serviço obsidian', async () => {
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), '2026-01-01T12:00:00Z');
    await fs.writeFile(path.join(state, 'ultimo-erro'), 'sessão expirada');
    const text = await formatVaultStatus();
    expect(text).toContain('sem sincronizar desde 01/01 09:00');
    expect(text).toContain('sessão expirada');
    expect(text).toMatch(/Entendi:[\s\S]*Próximo passo:/);
  });

  it('AC2: aponta subpasta da Mckinsey fora da exclusão', async () => {
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), new Date().toISOString());
    const text = await formatVaultStatus();
    expect(text).toContain('Pasta Nova');
    expect(text).not.toContain('Clientes');
    expect(text).toContain('VAULT_EXCLUDED_FOLDERS');
  });

  it('AC6: mostra o push abortado do espelho', async () => {
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), new Date().toISOString());
    (redis.get as any).mockResolvedValue(
      JSON.stringify({ ok: false, at: '2026-12-26T15:00:00Z', message: 'Push do espelho abortado: 1 caminho(s) fora da regra de leitura.' })
    );
    expect(await formatVaultStatus()).toContain('⚠️ Push do espelho abortado');
    expect((await getVaultStatus()).mirror?.ok).toBe(false);
  });

  it('espelho que ainda não rodou não conta como "tudo em dia"', async () => {
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), new Date().toISOString());
    process.env.VAULT_EXCLUDED_FOLDERS = 'Mckinsey/Clientes,Mckinsey/Pasta Nova';
    process.env.VAULT_MIRROR_REPO = 'git@github.com:exemplo/espelho.git';
    let text = await formatVaultStatus();
    expect(text).toContain('ainda não rodou; roda a cada 15 min');
    expect(text).toContain('jobs/vaultMirror/trigger');
    expect(text).not.toContain('está tudo em dia');

    delete process.env.VAULT_MIRROR_REPO;
    text = await formatVaultStatus();
    expect(text).toContain('Espelho para o Claude Duet não configurado');
    expect(text).not.toContain('está tudo em dia');
  });

  it('com cofre sincronizado e espelho em dia: nenhum próximo passo', async () => {
    await fs.writeFile(path.join(state, 'ultima-sincronizacao'), new Date().toISOString());
    process.env.VAULT_EXCLUDED_FOLDERS = 'Mckinsey/Clientes,Mckinsey/Pasta Nova';
    (redis.get as any).mockResolvedValue(JSON.stringify({ ok: true, at: '2026-12-26T15:00:00Z', message: 'Espelho em dia.' }));
    expect(await formatVaultStatus()).toContain('está tudo em dia');
  });

  it('AC7: sem cofre, mensagem acionável', async () => {
    delete process.env.VAULT_PATH;
    const text = await formatVaultStatus();
    expect(text).toContain('❌ Cofre do Obsidian não configurado no servidor');
    expect(text).toContain('infra/OPERATIONS.md');
  });
});
