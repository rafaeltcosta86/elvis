import Redis from 'ioredis';

/** Cliente Redis do worker para estados pequenos (espelho do cofre, avisos únicos). */
let client: Redis | null = null;

export function getRedis(): Redis {
  if (!client) {
    client = new Redis({
      host: process.env.REDIS_HOST || 'redis',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      maxRetriesPerRequest: 3,
    });
  }
  return client;
}
