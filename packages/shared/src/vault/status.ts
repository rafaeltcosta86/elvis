import { promises as fs } from 'fs';
import path from 'path';
import { MCKINSEY_DIR, mckinseyFoldersMissingExclusion, parseExcludedFolders } from './policy';
import { listSubfolders, vaultLooksConfigured } from './fsVault';

/**
 * Saúde do cofre para o /status e o health-check (issue #115, AC2 e AC8).
 * O container `obsidian` grava a hora da última sincronização bem-sucedida em
 * `<VAULT_SYNC_STATE_DIR>/ultima-sincronizacao` (o `ob sync-status` não informa essa hora).
 */

export const SYNC_STALE_HOURS = 6;
/** Chave do Redis onde o worker grava o último estado do espelho para o Claude Duet. */
export const VAULT_MIRROR_STATE_KEY = 'vault:mirror:state';
export const LAST_SYNC_FILE = 'ultima-sincronizacao';
export const LAST_ERROR_FILE = 'ultimo-erro';

export interface VaultHealth {
  configured: boolean;
  lastSyncAt: Date | null;
  /** Sem sincronizar há mais de SYNC_STALE_HOURS horas (ou nunca sincronizou). */
  syncStale: boolean;
  lastSyncError: string | null;
  /** Subpastas da Mckinsey no disco que faltam em VAULT_EXCLUDED_FOLDERS. */
  mckinseyMissingExclusion: string[];
}

export interface VaultEnv {
  vaultPath?: string;
  syncStateDir?: string;
  excludedFolders?: string;
}

export function vaultEnvFromProcess(): VaultEnv {
  return {
    vaultPath: process.env.VAULT_PATH || undefined,
    syncStateDir: process.env.VAULT_SYNC_STATE_DIR || undefined,
    excludedFolders: process.env.VAULT_EXCLUDED_FOLDERS,
  };
}

async function readTrimmed(file: string): Promise<string | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  return text === null ? null : text.trim() || null;
}

export async function readLastSync(syncStateDir: string | undefined): Promise<Date | null> {
  if (!syncStateDir) return null;
  const raw = await readTrimmed(path.join(syncStateDir, LAST_SYNC_FILE));
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function getVaultHealth(env: VaultEnv = vaultEnvFromProcess(), now: Date = new Date()): Promise<VaultHealth> {
  const configured = await vaultLooksConfigured(env.vaultPath);
  const lastSyncAt = await readLastSync(env.syncStateDir);
  const syncStale = !lastSyncAt || now.getTime() - lastSyncAt.getTime() > SYNC_STALE_HOURS * 3600 * 1000;
  const rawError = env.syncStateDir ? await readTrimmed(path.join(env.syncStateDir, LAST_ERROR_FILE)) : null;
  const subfolders = configured && env.vaultPath ? await listSubfolders(env.vaultPath, MCKINSEY_DIR) : [];
  return {
    configured,
    lastSyncAt,
    syncStale,
    lastSyncError: rawError ? rawError.slice(0, 300) : null,
    mckinseyMissingExclusion: mckinseyFoldersMissingExclusion(subfolders, parseExcludedFolders(env.excludedFolders)),
  };
}
