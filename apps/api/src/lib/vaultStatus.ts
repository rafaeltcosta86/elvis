import { formatInTimeZone } from 'date-fns-tz';
import { getVaultHealth, VAULT_MIRROR_STATE_KEY, SYNC_STALE_HOURS } from '@elvis/shared';
import redis from './redis';

/**
 * Estado do cofre do Obsidian e do espelho para o Claude Duet (issue #115, AC2, AC7, AC8),
 * para o comando /status no WhatsApp e a rota GET /status.
 */

const TIMEZONE = 'America/Sao_Paulo';

interface MirrorState {
  ok: boolean;
  at: string;
  message: string;
}

export interface VaultStatus {
  enabled: boolean;
  configured: boolean;
  lastSyncAt: string | null;
  syncStale: boolean;
  lastSyncError: string | null;
  mckinseyMissingExclusion: string[];
  mirror: MirrorState | null;
}

async function readMirrorState(): Promise<MirrorState | null> {
  try {
    const raw = await redis.get(VAULT_MIRROR_STATE_KEY);
    return raw ? (JSON.parse(raw) as MirrorState) : null;
  } catch {
    return null;
  }
}

export async function getVaultStatus(): Promise<VaultStatus> {
  const health = await getVaultHealth();
  return {
    enabled: Boolean(process.env.VAULT_PATH),
    configured: health.configured,
    lastSyncAt: health.lastSyncAt?.toISOString() ?? null,
    syncStale: health.syncStale,
    lastSyncError: health.lastSyncError,
    mckinseyMissingExclusion: health.mckinseyMissingExclusion,
    mirror: await readMirrorState(),
  };
}

const when = (iso: string) => formatInTimeZone(new Date(iso), TIMEZONE, 'dd/MM HH:mm');

/** Resposta do /status no WhatsApp, no contrato de três partes. */
export async function formatVaultStatus(): Promise<string> {
  const s = await getVaultStatus();
  const lines: string[] = ['📊 Entendi: status do cofre do Obsidian e do espelho para o Claude Duet.', ''];
  const next: string[] = [];

  if (!s.configured) {
    lines.push('🗂️ Cofre: ❌ Cofre do Obsidian não configurado no servidor.');
    next.push('seguir a seção "Cofre do Obsidian" do infra/OPERATIONS.md');
  } else if (s.syncStale) {
    lines.push(
      s.lastSyncAt
        ? `🗂️ Cofre: ⚠️ sem sincronizar desde ${when(s.lastSyncAt)} (mais de ${SYNC_STALE_HOURS} h).`
        : '🗂️ Cofre: ⚠️ sem registro de sincronização.'
    );
    if (s.lastSyncError) lines.push(`   Último erro: ${s.lastSyncError}`);
    next.push('ver os logs do serviço obsidian na VPS');
  } else {
    lines.push(`🗂️ Cofre: ✅ sincronizado às ${when(s.lastSyncAt!)}.`);
  }

  if (s.mckinseyMissingExclusion.length > 0) {
    lines.push(`⚠️ Subpastas da Mckinsey descendo para a VPS (o Elvis não lê): ${s.mckinseyMissingExclusion.join(', ')}.`);
    next.push('incluir essas pastas em VAULT_EXCLUDED_FOLDERS e reiniciar o serviço obsidian');
  }

  if (!s.mirror) {
    if (!process.env.VAULT_MIRROR_REPO) {
      lines.push('🔁 Espelho: ❌ Espelho para o Claude Duet não configurado (falta VAULT_MIRROR_REPO).');
      next.push('configurar o espelho (infra/OPERATIONS.md, seção Cofre do Obsidian)');
    } else {
      lines.push('🔁 Espelho: ⏳ ainda não rodou; roda a cada 15 min (:00, :15, :30, :45).');
      next.push('esperar a primeira execução do espelho, ou dispará-la na VPS com curl -X POST http://127.0.0.1:3000/jobs/vaultMirror/trigger');
    }
  } else {
    lines.push(`🔁 Espelho: ${s.mirror.ok ? '✅' : '⚠️'} ${s.mirror.message} (${when(s.mirror.at)})`);
    if (!s.mirror.ok) next.push('conferir o espelho (infra/OPERATIONS.md, seção Cofre do Obsidian)');
  }

  lines.push('', `👉 Próximo passo: ${next.length ? next.join('; ') : 'nenhum, está tudo em dia'}.`);
  return lines.join('\n');
}
