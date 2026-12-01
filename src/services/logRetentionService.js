const fs = require('fs');
const path = require('path');
const readline = require('readline');
const mongoose = require('mongoose');
const SystemLog = require('../models/SystemLog');
const { RecentActivity } = require('../models/RecentActivity');
const logger = require('../utils/logger');

const DEFAULT_RETENTION_DAYS = 90; // 3 months
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // Run once every 24 hours
let retentionInterval = null;

/**
 * Ensures MongoDB TTL indexes exist on log collections.
 * Automatically handles conflicts with existing non-TTL indexes.
 */
async function ensureTtlIndexes(daysToKeep = DEFAULT_RETENTION_DAYS) {
  try {
    if (mongoose.connection.readyState !== 1) {
      return { success: false, message: 'Database not connected' };
    }

    const expireAfterSeconds = daysToKeep * 24 * 60 * 60;

    // 1. Ensure SystemLog TTL index
    const systemLogCollection = SystemLog.collection;
    if (systemLogCollection) {
      const existingIndexes = await systemLogCollection.indexes().catch(() => []);
      const ttlIndex = existingIndexes.find(idx => idx.name === 'timestamp_1' || idx.key?.timestamp === 1);

      if (ttlIndex) {
        if (ttlIndex.expireAfterSeconds !== expireAfterSeconds) {
          // Drop outdated TTL index to recreate with updated retention
          await systemLogCollection.dropIndex(ttlIndex.name).catch(() => {});
          await systemLogCollection.createIndex({ timestamp: 1 }, { expireAfterSeconds });
        }
      } else {
        await systemLogCollection.createIndex({ timestamp: 1 }, { expireAfterSeconds }).catch(() => {});
      }
    }

    // 2. Ensure RecentActivity TTL index
    const activityCollection = RecentActivity.collection;
    if (activityCollection) {
      const existingIndexes = await activityCollection.indexes().catch(() => []);
      const ttlIndex = existingIndexes.find(idx => idx.name === 'createdAt_1' || idx.key?.createdAt === 1);

      if (ttlIndex) {
        if (ttlIndex.expireAfterSeconds !== expireAfterSeconds) {
          await activityCollection.dropIndex(ttlIndex.name).catch(() => {});
          await activityCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds });
        }
      } else {
        await activityCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds }).catch(() => {});
      }
    }

    return { success: true };
  } catch (err) {
    logger.warn(`Failed to sync MongoDB TTL indexes for log retention: ${err.message}`);
    return { success: false, error: err.message };
  }
}

/**
 * Deletes MongoDB SystemLog and RecentActivity documents older than daysToKeep.
 */
async function cleanDatabaseLogs(daysToKeep = DEFAULT_RETENTION_DAYS) {
  if (mongoose.connection.readyState !== 1) {
    return { deletedSystemLogs: 0, deletedActivities: 0, error: 'Database not connected' };
  }

  const cutoff = new Date(Date.now() - daysToKeep * 24 * 60 * 60 * 1000);

  const [sysLogResult, activityResult] = await Promise.all([
    SystemLog.deleteMany({ timestamp: { $lt: cutoff } }).catch(err => ({ deletedCount: 0, error: err.message })),
    RecentActivity.deleteMany({ createdAt: { $lt: cutoff } }).catch(err => ({ deletedCount: 0, error: err.message }))
  ]);

  return {
    deletedSystemLogs: sysLogResult.deletedCount || 0,
    deletedActivities: activityResult.deletedCount || 0,
    cutoffDate: cutoff
  };
}

/**
 * Trims physical log files in logs/ folder older than daysToKeep.
 * Uses line-by-line streaming to avoid loading large log files into memory.
 */
async function cleanPhysicalLogFile(filePath, daysToKeep = DEFAULT_RETENTION_DAYS) {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false };
  }

  const cutoffTime = Date.now() - daysToKeep * 24 * 60 * 60 * 1000;
  const tempPath = `${filePath}.tmp-${Date.now()}`;
  const initialStat = fs.statSync(filePath);

  let totalLines = 0;
  let retainedLines = 0;
  let discardedLines = 0;

  const readStream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const writeStream = fs.createWriteStream(tempPath, { encoding: 'utf8' });
  const rl = readline.createInterface({
    input: readStream,
    crlfDelay: Infinity
  });

  for await (const line of rl) {
    totalLines++;
    if (!line.trim()) continue;

    let lineDate = null;

    // Check JSON log format: {"timestamp":"2026-..."}
    if (line.charCodeAt(0) === 123) { // '{'
      try {
        const parsed = JSON.parse(line);
        if (parsed.timestamp) {
          lineDate = new Date(parsed.timestamp).getTime();
        }
      } catch (_) {
        // Not JSON
      }
    }

    // Fallback timestamp regex check if not parsed as JSON
    if (!lineDate) {
      const match = line.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/);
      if (match) {
        lineDate = new Date(match[1]).getTime();
      }
    }

    // If line has a valid date and is older than cutoff, discard it
    if (lineDate && !isNaN(lineDate)) {
      if (lineDate < cutoffTime) {
        discardedLines++;
        continue;
      }
    }

    // Retain line
    retainedLines++;
    writeStream.write(line + '\n');
  }

  await new Promise(resolve => writeStream.end(resolve));

  // Atomically replace original file with pruned temp file
  try {
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    throw err;
  }

  const finalStat = fs.existsSync(filePath) ? fs.statSync(filePath) : { size: 0 };

  return {
    path: path.basename(filePath),
    totalLines,
    retainedLines,
    discardedLines,
    originalSize: initialStat.size,
    newSize: finalStat.size,
    freedBytes: Math.max(0, initialStat.size - finalStat.size)
  };
}

/**
 * Trims all physical log files in the backend logs directory.
 */
async function cleanPhysicalLogFiles(daysToKeep = DEFAULT_RETENTION_DAYS) {
  const logsDir = path.resolve(__dirname, '../../logs');
  if (!fs.existsSync(logsDir)) {
    return [];
  }

  const results = [];
  const logFiles = ['combined.log', 'error.log'];

  for (const file of logFiles) {
    const fullPath = path.join(logsDir, file);
    if (fs.existsSync(fullPath)) {
      try {
        const fileResult = await cleanPhysicalLogFile(fullPath, daysToKeep);
        results.push(fileResult);
      } catch (err) {
        logger.error(`Error pruning log file ${file}:`, err);
        results.push({ path: file, error: err.message });
      }
    }
  }

  return results;
}

/**
 * Runs a full cleanup across database and physical log files.
 */
async function runFullCleanup(daysToKeep = DEFAULT_RETENTION_DAYS) {
  logger.info(`🧹 Starting automated log retention cleanup (keeping last ${daysToKeep} days / 3 months)...`);

  const [dbResult, fileResults] = await Promise.all([
    cleanDatabaseLogs(daysToKeep),
    cleanPhysicalLogFiles(daysToKeep)
  ]);

  logger.info(
    `✅ Log retention cleanup complete: ` +
    `${dbResult.deletedSystemLogs} system logs, ` +
    `${dbResult.deletedActivities} activities removed from DB. ` +
    `Physical files pruned: ${fileResults.map(f => `${f.path} (-${Math.round((f.freedBytes || 0) / 1024)} KB)`).join(', ')}`
  );

  return {
    success: true,
    daysToKeep,
    cutoffDate: dbResult.cutoffDate,
    deletedSystemLogs: dbResult.deletedSystemLogs,
    deletedActivities: dbResult.deletedActivities,
    fileResults
  };
}

/**
 * Returns current retention policy and log statistics.
 */
async function getRetentionStatus(daysToKeep = DEFAULT_RETENTION_DAYS) {
  const cutoff = new Date(Date.now() - daysToKeep * 24 * 60 * 60 * 1000);

  let systemLogsCount = 0;
  let oldestSystemLog = null;
  let newestSystemLog = null;
  let systemLogsOlderThanCutoff = 0;

  let activitiesCount = 0;
  let oldestActivity = null;
  let newestActivity = null;
  let activitiesOlderThanCutoff = 0;

  if (mongoose.connection.readyState === 1) {
    [
      systemLogsCount,
      oldestSystemLog,
      newestSystemLog,
      systemLogsOlderThanCutoff,
      activitiesCount,
      oldestActivity,
      newestActivity,
      activitiesOlderThanCutoff
    ] = await Promise.all([
      SystemLog.countDocuments(),
      SystemLog.findOne().sort({ timestamp: 1 }).select('timestamp').lean(),
      SystemLog.findOne().sort({ timestamp: -1 }).select('timestamp').lean(),
      SystemLog.countDocuments({ timestamp: { $lt: cutoff } }),
      RecentActivity.countDocuments(),
      RecentActivity.findOne().sort({ createdAt: 1 }).select('createdAt').lean(),
      RecentActivity.findOne().sort({ createdAt: -1 }).select('createdAt').lean(),
      RecentActivity.countDocuments({ createdAt: { $lt: cutoff } })
    ]);
  }

  // File size checks
  const logsDir = path.resolve(__dirname, '../../logs');
  const fileStats = {};
  ['combined.log', 'error.log'].forEach(filename => {
    const p = path.join(logsDir, filename);
    if (fs.existsSync(p)) {
      const st = fs.statSync(p);
      fileStats[filename] = {
        sizeBytes: st.size,
        sizeMb: (st.size / (1024 * 1024)).toFixed(2)
      };
    } else {
      fileStats[filename] = { sizeBytes: 0, sizeMb: '0.00' };
    }
  });

  return {
    policy: {
      retentionDays: daysToKeep,
      retentionMonths: 3,
      autoDeleteEnabled: true,
      schedule: 'Daily at 00:00 (every 24h) + MongoDB TTL thread',
      cutoffDate: cutoff
    },
    systemLogs: {
      total: systemLogsCount,
      oldestTimestamp: oldestSystemLog?.timestamp || null,
      newestTimestamp: newestSystemLog?.timestamp || null,
      expiredCount: systemLogsOlderThanCutoff
    },
    auditActivities: {
      total: activitiesCount,
      oldestTimestamp: oldestActivity?.createdAt || null,
      newestTimestamp: newestActivity?.createdAt || null,
      expiredCount: activitiesOlderThanCutoff
    },
    fileLogs: fileStats
  };
}

/**
 * Initializes log retention scheduler and sets up TTL indexes.
 */
function initLogRetention(daysToKeep = DEFAULT_RETENTION_DAYS) {
  // Ensure TTL indexes once DB is connected
  if (mongoose.connection.readyState === 1) {
    ensureTtlIndexes(daysToKeep);
  } else {
    mongoose.connection.once('connected', () => {
      ensureTtlIndexes(daysToKeep);
    });
  }

  // Run initial cleanup 15 seconds after server startup
  setTimeout(() => {
    runFullCleanup(daysToKeep).catch(err => {
      logger.error('Initial log retention cleanup error:', err);
    });
  }, 15000);

  // Set recurring daily interval
  if (!retentionInterval) {
    retentionInterval = setInterval(() => {
      runFullCleanup(daysToKeep).catch(err => {
        logger.error('Scheduled log retention cleanup error:', err);
      });
    }, CHECK_INTERVAL_MS);

    // Unref so this interval does not prevent process exit in tests or worker threads
    if (retentionInterval.unref) {
      retentionInterval.unref();
    }
  }

  logger.info(`🕒 Log retention service started: keeping logs for 3 months (${daysToKeep} days) with automated daily purge`);
}

/**
 * Stops log retention scheduler.
 */
function stopLogRetention() {
  if (retentionInterval) {
    clearInterval(retentionInterval);
    retentionInterval = null;
    logger.info('🛑 Log retention service stopped');
  }
}

module.exports = {
  initLogRetention,
  stopLogRetention,
  runFullCleanup,
  getRetentionStatus,
  ensureTtlIndexes,
  cleanDatabaseLogs,
  cleanPhysicalLogFiles,
  DEFAULT_RETENTION_DAYS
};

