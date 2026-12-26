import { formatInTimeZone } from 'date-fns-tz';
import { getVaultHealth } from '@elvis/shared';
import prisma from '../lib/prisma';
import { sendMessage } from '../lib/messenger';
import { isQuietHours } from '../lib/quietHours';
import { sendAlert } from '../lib/alertService';
import { getRedis } from '../lib/redisClient';
import { MIRROR_STATE_KEY, runVaultMirror, type MirrorDeps, type MirrorState } from '../lib/vaultMirror';

/**
 * Jobs do cofre do Obsidian (issue #115):
 * - vaultMirrorJob (a cada 15 min): espelho para o repositório privado + aviso do resultado do Claude Duet.
 * - checkVaultHealth (junto do queueHealthCheck, de hora em hora): sincronização parada há mais de 6 h,
 *   subpasta da McKinsey fora da exclusão e push do espelho abortado. Um alerta por problema por dia.
 */

const TIMEZONE = 'America/Sao_Paulo';
const OWNER_PHONE = () => process.env.OWNER_PHONE || '551199999999';
const ALERT_DEDUP_SECONDS = 24 * 3600;

function deps(): MirrorDeps {
  const redis = getRedis();
  return {
    notifyOwner: (text) => sendMessage(OWNER_PHONE(), text),
    audit: async (action, summary) => {
      await prisma.auditLog.create({ data: { actor: 'elvis-worker', action, entity_type: 'Vault', entity_id: null, summary } });
    },
    claimOnce: async (key, ttl) => (await redis.set(key, '1', 'EX', ttl, 'NX')) === 'OK',
    release: async (key) => {
      await redis.del(key);
    },
    saveState: async (state) => {
      await redis.set(MIRROR_STATE_KEY, JSON.stringify(state));
    },
    isQuietHours: () => isQuietHours(),
  };
}

let loggedNotConfigured = false;

export async function vaultMirrorJob(): Promise<void> {
  const state = await runVaultMirror(deps());
  if (state.ok) {
    loggedNotConfigured = false;
    console.log(`[vaultMirror] ${state.message}`);
  } else if (!state.message.startsWith('❌') || !loggedNotConfigured) {
    loggedNotConfigured = state.message.startsWith('❌');
    console.warn(`[vaultMirror] ${state.message}`);
  }
}

async function alertOncePerDay(key: string, message: string): Promise<void> {
  const fresh = (await getRedis().set(`vault:alert:${key}`, '1', 'EX', ALERT_DEDUP_SECONDS, 'NX')) === 'OK';
  if (fresh) await sendAlert(message);
}

/** Sem VAULT_PATH o cofre está desligado e nada é avisado. */
export async function checkVaultHealth(): Promise<void> {
  if (!process.env.VAULT_PATH) return;
  const health = await getVaultHealth();
  if (!health.configured) return;

  if (health.syncStale) {
    const since = health.lastSyncAt ? formatInTimeZone(health.lastSyncAt, TIMEZONE, 'dd/MM HH:mm') : 'nunca';
    await alertOncePerDay(
      'sync-stale',
      `Cofre do Obsidian sem sincronizar desde ${since}. Próximo passo: na VPS, docker compose -f docker-compose.prod.yml logs --tail 50 obsidian`
    );
  }
  if (health.mckinseyMissingExclusion.length > 0) {
    await alertOncePerDay(
      `mckinsey-${health.mckinseyMissingExclusion.join('|')}`,
      `Subpasta nova na Mckinsey descendo para a VPS: ${health.mckinseyMissingExclusion.join(', ')}. O Elvis não lê nem espelha. ` +
        'Próximo passo: incluir em VAULT_EXCLUDED_FOLDERS no .env.prod e reiniciar o serviço obsidian.'
    );
  }
  const raw = await getRedis().get(MIRROR_STATE_KEY);
  const mirror = raw ? (JSON.parse(raw) as MirrorState) : null;
  if (mirror && !mirror.ok && mirror.message.startsWith('Push do espelho abortado')) {
    await alertOncePerDay('mirror-aborted', `${mirror.message} Próximo passo: rodar /status e conferir o repositório privado.`);
  }
}
