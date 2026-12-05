import cron, { type ScheduledTask } from 'node-cron';
import fs from 'fs';
import path from 'path';
import { getDb, closeDb, resetDb } from '../db/index.js';
import type { Feed, TtsService } from '../db/index.js';
import { resetFailedRetries, resetConvertingArticles, resetAllArticlesForRegen } from '../db/articles.js';
import { setWorkerStatus, consumeWorkerTrigger } from '../db/worker-state.js';
import { getFeeds } from '../db/feeds.js';
import { getTtsServiceById } from '../db/tts-services.js';
import { processFeed, processPendingArticles } from '../services/rss.js';
import { runCleanup } from '../services/cleanup.js';
import { env } from '../utils/env.js';
import { logger } from '../utils/logger.js';

const DATA_DIR = path.join(process.cwd(), 'data');
const TRIGGER_POLL_MS = 5000;
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
const DB_PATH = path.join(DATA_DIR, 'narratio.db');

function buildTtsOpts(feed: Feed, ttsService: TtsService) {
  return {
    feedId: feed.id,
    language: feed.language,
    maxRetries: env.TTS_MAX_RETRIES(),
    tts: {
      host: ttsService.host,
      port: ttsService.port,
      timeoutMs: env.TTS_TIMEOUT(),
      outputDir: AUDIO_DIR,
    },
    audioDir: AUDIO_DIR,
  };
}

function buildRssOpts(feed: Feed, ttsService: TtsService) {
  return {
    feedUrl: feed.rss_url,
    fetchTimeoutMs: env.RSS_FETCH_TIMEOUT(),
    ...buildTtsOpts(feed, ttsService),
  };
}

function buildCleanupOpts(feed: Feed) {
  return {
    feedId: feed.id,
    maxAudioFiles: feed.max_audio_files ?? Infinity,
    maxAudioSizeMb: feed.max_audio_size_mb ?? Infinity,
    audioDir: AUDIO_DIR,
  };
}

let isRunning = false;

async function runOnce(isFirst = false): Promise<void> {
  if (isRunning) {
    logger.info('Skipping RSS poll — previous run still in progress');
    return;
  }
  isRunning = true;
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const db = getDb(DB_PATH);
  if (isFirst) {
    const stuck = resetConvertingArticles(db);
    if (stuck > 0) logger.warn(`Reset ${stuck} stuck 'converting' articles to pending`);
  }
  consumeWorkerTrigger(db);
  setWorkerStatus(db, 'running');
  try {
    const feeds = getFeeds(db);
    if (feeds.length === 0) {
      logger.warn('No feeds configured — nothing to process');
      return;
    }
    for (const feed of feeds) {
      const ttsService = getTtsServiceById(db, feed.tts_service_id);
      if (!ttsService) {
        logger.warn(`Feed "${feed.name}" references unknown TTS service id=${feed.tts_service_id}, skipping`);
        continue;
      }
      await processFeed(db, buildRssOpts(feed, ttsService));
      runCleanup(db, buildCleanupOpts(feed));
    }
  } catch (err) {
    logger.error('Worker run failed', err);
  } finally {
    try { setWorkerStatus(db, 'idle'); } catch { /* db may be closed during shutdown */ }
    isRunning = false;
  }
}

async function runPendingCheck(): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  const db = getDb(DB_PATH);
  setWorkerStatus(db, 'running');
  try {
    const feeds = getFeeds(db);
    for (const feed of feeds) {
      const ttsService = getTtsServiceById(db, feed.tts_service_id);
      if (!ttsService) continue;
      await processPendingArticles(db, buildTtsOpts(feed, ttsService));
    }
  } catch (err) {
    logger.error('Pending check failed', err);
  } finally {
    try { setWorkerStatus(db, 'idle'); } catch { /* db may be closed during shutdown */ }
    isRunning = false;
  }
}

function handleForceReset(): void {
  logger.warn('--force-reset: deleting all audio files and reinitialising DB');
  try {
    if (fs.existsSync(AUDIO_DIR)) fs.rmSync(AUDIO_DIR, { recursive: true, force: true });
    if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
    resetDb();
  } catch (err) {
    logger.error('force-reset failed', err);
    process.exit(1);
  }
  logger.info('force-reset complete');
}

function handleRegenAudio(): void {
  logger.warn('--regen-audio: deleting all audio files and resetting all articles to pending');
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  if (fs.existsSync(AUDIO_DIR)) {
    for (const file of fs.readdirSync(AUDIO_DIR)) {
      if (file.endsWith('.wav')) fs.rmSync(path.join(AUDIO_DIR, file), { force: true });
    }
  }
  const db = getDb(DB_PATH);
  const count = resetAllArticlesForRegen(db);
  logger.info(`Deleted audio files and reset ${count} articles to pending`);
}

function handleRetryFailed(): void {
  logger.info('--retry-failed: resetting TTS retry counters');
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const db = getDb(DB_PATH);
  const count = resetFailedRetries(db);
  logger.info(`Reset ${count} failed articles to pending`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const forceReset = args.includes('--force-reset');
  const retryFailed = args.includes('--retry-failed');
  const regenAudio = args.includes('--regen-audio');

  if (forceReset) {
    handleForceReset();
    process.exit(0);
  }
  // FORCE_RESET is handled by docker-entrypoint.sh, before the server starts.
  // Resetting here would delete the database the already-running server holds
  // open, leaving the two processes on different files.
  if (regenAudio) {
    handleRegenAudio();
    process.exit(0);
  }
  if (retryFailed) handleRetryFailed();

  const pollInterval = env.POLL_INTERVAL();

  let shuttingDown = false;
  const cronTasks: ScheduledTask[] = [];
  const intervalTimers: NodeJS.Timeout[] = [];

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Worker shutting down…');
    for (const task of cronTasks) task.stop();
    for (const timer of intervalTimers) clearInterval(timer);
    closeDb();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  logger.info('Worker starting');

  // Recover from any prior crash where status was left as 'running'.
  setWorkerStatus(getDb(DB_PATH), 'idle');

  // Run immediately on startup (reset any stale converting articles first)
  await runOnce(true);

  if (!pollInterval) {
    logger.info('No POLL_INTERVAL set — running once and exiting');
    closeDb();
    return;
  }

  if (!cron.validate(pollInterval)) {
    logger.error(`Invalid POLL_INTERVAL cron expression: ${pollInterval}`);
    closeDb();
    process.exit(1);
  }

  logger.info(`Scheduling RSS poll: ${pollInterval}`);
  cronTasks.push(cron.schedule(pollInterval, async () => {
    if (shuttingDown) return;
    await runOnce();
  }));

  // Check every minute for pending/retryable work (e.g. triggered via web UI)
  cronTasks.push(cron.schedule('* * * * *', async () => {
    if (shuttingDown) return;
    await runPendingCheck();
  }));
  logger.info('Scheduling pending check: every minute');

  // Poll for on-demand run requests (set via POST /api/worker/run)
  intervalTimers.push(setInterval(async () => {
    if (shuttingDown || isRunning) return;
    const db = getDb(DB_PATH);
    if (consumeWorkerTrigger(db)) {
      logger.info('On-demand worker run triggered');
      await runOnce();
    }
  }, TRIGGER_POLL_MS));
  logger.info(`Scheduling on-demand trigger check: every ${TRIGGER_POLL_MS / 1000}s`);
}

main().catch((err) => {
  logger.error('Fatal worker error', err);
  process.exit(1);
});
