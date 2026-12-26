import { Router } from 'express';
import prisma from '../lib/prisma';
import redis from '../lib/redis';
import { sanitizeError } from '../lib/logger';
import { getVaultStatus } from '../lib/vaultStatus';

const router = Router();
const startTime = Date.now();

router.get('/status', async (_req, res) => {
  let dbStatus = 'error';
  let redisStatus = 'error';

  // Check database
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbStatus = 'ok';
  } catch (err) {
    console.error('DB check failed:', sanitizeError(err));
  }

  // Check redis
  try {
    await redis.ping();
    redisStatus = 'ok';
  } catch (err) {
    console.error('Redis check failed:', sanitizeError(err));
  }

  const uptime = Math.floor((Date.now() - startTime) / 1000);

  // Cofre do Obsidian e espelho (issue #115). Falha aqui não derruba o /status.
  const vault = await getVaultStatus().catch((err) => {
    console.error('Vault status failed:', sanitizeError(err));
    return null;
  });

  res.json({
    version: '0.0.1',
    uptime,
    db: dbStatus,
    redis: redisStatus,
    vault,
  });
});

export default router;
