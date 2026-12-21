import { NextResponse } from 'next/server';
import { requireAuth, authError } from '@/lib/api-auth';
import { getAllQueueHealth } from '@/lib/queue/health';
import { prisma } from '@/lib/db';
import { redis } from '@/lib/redis';
import { HEARTBEAT_KEY, HEARTBEAT_TTL_SECONDS } from '@/lib/workers/heartbeat';

export const dynamic = 'force-dynamic';

/**
 * GET /api/health/workers — detailed worker / queue status for ops dashboards.
 * SUPERADMIN only: expone code e run di piattaforma non filtrati per tenant.
 */
export async function GET() {
  try {
    await requireAuth({ roles: ['SUPERADMIN'] });
  } catch (e) {
    const r = authError(e);
    if (r) return r;
    throw e;
  }

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [queues, lastRuns, failedRuns, heartbeatRaw, emailFailed24h, emailSent24h, recentEmailFailures] = await Promise.all([
    getAllQueueHealth(),
    prisma.automationRun.findMany({
      orderBy: { startedAt: 'desc' },
      take: 10,
      select: { id: true, jobName: true, startedAt: true, finishedAt: true, status: true },
    }),
    prisma.automationRun.findMany({
      where: { status: 'FAILED' },
      orderBy: { startedAt: 'desc' },
      take: 10,
      select: { id: true, jobName: true, startedAt: true, error: true },
    }),
    redis.get(HEARTBEAT_KEY),
    // 298 email fallite in produzione sono rimaste invisibili per mesi
    // perché nessun endpoint le aggregava: ora bastano questi due numeri
    // per accorgersi subito se il canale email è di nuovo rotto.
    prisma.emailLog.count({ where: { status: 'FAILED', createdAt: { gte: since24h } } }),
    prisma.emailLog.count({ where: { status: 'SENT', createdAt: { gte: since24h } } }),
    prisma.emailLog.findMany({
      where: { status: 'FAILED', createdAt: { gte: since24h } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, to: true, subject: true, sourceType: true, error: true, createdAt: true },
    }),
  ]);

  const emailHealth = {
    sent24h: emailSent24h,
    failed24h: emailFailed24h,
    healthy: emailFailed24h === 0 || emailSent24h > 0,
    recentFailures: recentEmailFailures,
  };

  // Freschezza dell'heartbeat del container worker: la chiave ha TTL, quindi
  // un worker morto da più di HEARTBEAT_TTL_SECONDS risulta lastBeat: null.
  const lastBeatMs = heartbeatRaw ? Number(heartbeatRaw) : null;
  const freshSeconds =
    lastBeatMs && Number.isFinite(lastBeatMs)
      ? Math.round((Date.now() - lastBeatMs) / 1000)
      : null;
  const workerHeartbeat = {
    lastBeat: lastBeatMs && Number.isFinite(lastBeatMs) ? new Date(lastBeatMs).toISOString() : null,
    freshSeconds,
    healthy: freshSeconds !== null && freshSeconds <= HEARTBEAT_TTL_SECONDS,
  };

  return NextResponse.json({
    queues,
    workerHeartbeat,
    email: emailHealth,
    recentRuns: lastRuns,
    recentFailures: failedRuns,
    timestamp: new Date().toISOString(),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
