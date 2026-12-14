const mongoose = require('mongoose');
const { buildZip, parseZip } = require('../utils/zipBuilder');

/**
 * GET /api/app-config/backup?academicYearId=all|<id>
 * Exports all MongoDB collections (or filtered by a specific academic year) as a downloadable .zip archive.
 */
exports.downloadDatabaseBackup = async (req, res) => {
  try {
    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ message: 'Database connection is not ready' });
    }

    const { academicYearId } = req.query;
    const isSpecificYear = Boolean(academicYearId && academicYearId !== 'all');

    let yearDoc = null;
    let yearOid = null;
    let yearClassIds = [];

    if (isSpecificYear) {
      if (!mongoose.Types.ObjectId.isValid(academicYearId)) {
        return res.status(400).json({ message: 'Invalid academicYearId' });
      }
      yearOid = new mongoose.Types.ObjectId(academicYearId);
      yearDoc = await db.collection('academicyears').findOne({ _id: yearOid });
      if (!yearDoc) {
        return res.status(404).json({ message: 'Academic year not found' });
      }
      const yearClasses = await db
        .collection('classes')
        .find({ $or: [{ academicYear: yearOid }, { academicYear: academicYearId }] }, { projection: { _id: 1 } })
        .toArray();
      yearClassIds = yearClasses.map((c) => c._id);
    }

    const collectionsInfo = await db.listCollections().toArray();
    const collectionNames = collectionsInfo
      .map((c) => c.name)
      .filter((name) => !name.startsWith('system.'))
      .sort();

    const zipEntries = [];
    const manifestCollections = [];
    let totalDocuments = 0;

    for (const name of collectionNames) {
      const col = db.collection(name);
      let query = {};

      if (isSpecificYear) {
        const lower = name.toLowerCase();
        if (lower === 'academicyears') {
          query = { _id: yearOid };
        } else if (lower === 'classes') {
          query = { $or: [{ academicYear: yearOid }, { academicYear: academicYearId }] };
        } else if (lower === 'students') {
          query = {
            $or: [
              { academicYear: yearOid },
              { academicYear: academicYearId },
              { currentClass: { $in: yearClassIds } },
              { 'academicHistory.academicYear': yearOid },
              { 'academicHistory.academicYear': academicYearId },
            ],
          };
        } else {
          // Check if documents in this collection carry academicYear or class references
          const hasYearField = await col.findOne({ academicYear: { $exists: true } }, { projection: { _id: 1 } });
          if (hasYearField) {
            query = { $or: [{ academicYear: yearOid }, { academicYear: academicYearId }] };
          } else {
            const hasClassField = await col.findOne(
              { $or: [{ classId: { $exists: true } }, { class: { $exists: true } }] },
              { projection: { _id: 1 } }
            );
            if (hasClassField && yearClassIds.length > 0) {
              query = {
                $or: [
                  { classId: { $in: yearClassIds } },
                  { class: { $in: yearClassIds } },
                ],
              };
            }
          }
        }
      }

      const docs = await col.find(query).toArray();
      totalDocuments += docs.length;
      manifestCollections.push({ name, count: docs.length });

      zipEntries.push({
        name: `collections/${name}.json`,
        data: JSON.stringify(docs, null, 2),
      });
    }

    const manifest = {
      createdAt: new Date().toISOString(),
      scope: isSpecificYear ? 'academic_year' : 'all',
      academicYear: yearDoc
        ? { _id: yearDoc._id, name: yearDoc.name || yearDoc.year || String(yearDoc._id) }
        : null,
      totalCollections: collectionNames.length,
      totalDocuments,
      collections: manifestCollections,
    };

    zipEntries.unshift({
      name: 'backup_manifest.json',
      data: JSON.stringify(manifest, null, 2),
    });

    const zipBuffer = buildZip(zipEntries);
    const dateStamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    const scopeLabel = yearDoc
      ? (yearDoc.name || yearDoc.year || academicYearId).toString().replace(/[^a-zA-Z0-9_-]+/g, '_')
      : 'all-data';
    const filename = `ppmhss-backup-${scopeLabel}-${dateStamp}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', zipBuffer.length);
    return res.send(zipBuffer);
  } catch (error) {
    console.error('Database backup error:', error);
    return res.status(500).json({ message: 'Failed to create database backup', error: error.message });
  }
};

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function reviveValue(val) {
  if (typeof val === 'string') {
    if (OBJECT_ID_RE.test(val)) return new mongoose.Types.ObjectId(val);
    if (ISO_DATE_RE.test(val)) return new Date(val);
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(reviveValue);
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = reviveValue(v);
    }
    return out;
  }
  return val;
}

function isPlainObject(v) {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    !(v instanceof Date) &&
    !(v instanceof mongoose.Types.ObjectId) &&
    !Buffer.isBuffer(v)
  );
}

function isEmptyValue(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string' && v.trim() === '') return true;
  if (Array.isArray(v) && v.length === 0) return true;
  return false;
}

/**
 * Smartly merges an existing DB document with a backup document:
 * - Preserves `existing._id`
 * - Uses whichever document has the newer `updatedAt` as primary (defaulting to backup if equal/missing)
 * - Fills any missing/null/empty fields from the other document so no lost data stays missing
 * - Recursively merges nested plain objects
 */
function smartMergeDocs(existingDoc, backupDoc) {
  const existingTime = existingDoc?.updatedAt ? new Date(existingDoc.updatedAt).getTime() : 0;
  const backupTime = backupDoc?.updatedAt ? new Date(backupDoc.updatedAt).getTime() : 0;
  const primary = existingTime > backupTime ? existingDoc : backupDoc;
  const secondary = existingTime > backupTime ? backupDoc : existingDoc;

  const merged = {};
  const allKeys = new Set([...Object.keys(secondary || {}), ...Object.keys(primary || {})]);

  for (const key of allKeys) {
    if (key === '_id') continue;
    const pVal = primary[key];
    const sVal = secondary[key];

    if (isPlainObject(pVal) && isPlainObject(sVal)) {
      merged[key] = smartMergeDocs(sVal, pVal);
    } else if (Array.isArray(pVal) && Array.isArray(sVal)) {
      // Prefer non-empty array, or the larger array if primary is smaller (e.g. lost sub-entries)
      merged[key] = pVal.length >= sVal.length ? pVal : sVal;
    } else if (!isEmptyValue(pVal)) {
      merged[key] = pVal;
    } else if (!isEmptyValue(sVal)) {
      merged[key] = sVal;
    } else {
      merged[key] = pVal !== undefined ? pVal : sVal;
    }
  }

  if (existingDoc?._id) {
    merged._id = existingDoc._id;
  } else if (backupDoc?._id) {
    merged._id = backupDoc._id;
  }
  return merged;
}

/**
 * Builds a MongoDB filter for a unique index if all indexed fields exist in `doc`.
 */
function buildUniqueFilter(indexKey, doc) {
  const fields = Object.keys(indexKey);
  if (fields.length === 0) return null;
  const filter = {};
  for (const field of fields) {
    const parts = field.split('.');
    let val = doc;
    for (const part of parts) {
      if (val && typeof val === 'object' && part in val) {
        val = val[part];
      } else {
        val = undefined;
        break;
      }
    }
    if (val === undefined || val === null) return null;
    filter[field] = val;
  }
  return filter;
}

/**
 * POST /api/app-config/restore
 * Restores MongoDB collections from an uploaded .zip backup file.
 * Body/form field: restoreMode = 'merge' (smart conflict-resolving merge, default) | 'replace' (clear & insert).
 */
exports.restoreDatabaseBackup = async (req, res) => {
  try {
    const db = mongoose.connection.db;
    if (!db) {
      return res.status(503).json({ message: 'Database connection is not ready' });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ message: 'Please upload a valid .zip backup file' });
    }

    const restoreMode = req.body?.restoreMode === 'replace' ? 'replace' : 'merge';
    const entries = parseZip(req.file.buffer);
    const collectionEntries = entries.filter(
      (e) => e.name.startsWith('collections/') && e.name.endsWith('.json')
    );

    if (collectionEntries.length === 0) {
      return res.status(400).json({ message: 'Invalid backup archive: no collection files found' });
    }

    const details = [];
    let totalDocumentsRestored = 0;
    let totalConflictsResolved = 0;

    for (const entry of collectionEntries) {
      const colName = entry.name.replace(/^collections\//, '').replace(/\.json$/, '');
      if (!colName || colName.startsWith('system.')) continue;

      let rawDocs;
      try {
        rawDocs = JSON.parse(entry.data.toString('utf8'));
      } catch {
        return res.status(400).json({ message: `Corrupt JSON in ${entry.name}` });
      }
      if (!Array.isArray(rawDocs)) continue;

      const col = db.collection(colName);
      const docs = rawDocs.map(reviveValue);

      if (restoreMode === 'replace') {
        await col.deleteMany({});
        if (docs.length > 0) {
          const BATCH = 500;
          for (let i = 0; i < docs.length; i += BATCH) {
            await col.insertMany(docs.slice(i, i + BATCH), { ordered: false });
          }
        }
        totalDocumentsRestored += docs.length;
        details.push({ collection: colName, count: docs.length, inserted: docs.length, merged: 0, conflictsResolved: 0 });
      } else {
        // Smart Merge with automatic conflict resolution:
        // 1. Match by _id -> smartMergeDocs (fills missing/lost fields, preserves newer data)
        // 2. If _id not found, check unique indexes -> merge into conflicting doc instead of E11000 failure
        // 3. Otherwise insert missing document
        let inserted = 0;
        let merged = 0;
        let conflictsResolved = 0;

        if (docs.length > 0) {
          let uniqueIndexes = [];
          try {
            const indexes = await col.indexes();
            uniqueIndexes = indexes.filter((idx) => idx.unique && idx.name !== '_id_');
          } catch {
            uniqueIndexes = [];
          }

          // Prefetch existing docs matching any backup _id in this collection
          const backupIds = docs.map((d) => d._id).filter(Boolean);
          const existingById = new Map();
          const ID_BATCH = 500;
          for (let i = 0; i < backupIds.length; i += ID_BATCH) {
            const found = await col.find({ _id: { $in: backupIds.slice(i, i + ID_BATCH) } }).toArray();
            for (const f of found) {
              existingById.set(String(f._id), f);
            }
          }

          const ops = [];
          for (const backupDoc of docs) {
            const idKey = backupDoc._id ? String(backupDoc._id) : null;
            const existing = idKey ? existingById.get(idKey) : null;

            if (existing) {
              const resolved = smartMergeDocs(existing, backupDoc);
              ops.push({
                replaceOne: {
                  filter: { _id: existing._id },
                  replacement: resolved,
                },
              });
              merged++;
              conflictsResolved++;
            } else {
              // Check unique indexes to prevent duplicate-key (E11000) conflicts
              let conflictDoc = null;
              for (const idx of uniqueIndexes) {
                const uFilter = buildUniqueFilter(idx.key, backupDoc);
                if (uFilter) {
                  conflictDoc = await col.findOne(uFilter);
                  if (conflictDoc) break;
                }
              }

              if (conflictDoc) {
                const resolved = smartMergeDocs(conflictDoc, backupDoc);
                ops.push({
                  replaceOne: {
                    filter: { _id: conflictDoc._id },
                    replacement: resolved,
                  },
                });
                merged++;
                conflictsResolved++;
              } else {
                ops.push({ insertOne: { document: backupDoc } });
                inserted++;
              }
            }
          }

          const OP_BATCH = 500;
          for (let i = 0; i < ops.length; i += OP_BATCH) {
            try {
              await col.bulkWrite(ops.slice(i, i + OP_BATCH), { ordered: false });
            } catch (bulkErr) {
              // If any residual duplicate-key error occurs (e.g., partial unique index), continue cleanly
              if (bulkErr?.code !== 11000 && !String(bulkErr?.message || '').includes('E11000')) {
                throw bulkErr;
              }
            }
          }
        }

        totalDocumentsRestored += inserted + merged;
        totalConflictsResolved += conflictsResolved;
        details.push({
          collection: colName,
          count: inserted + merged,
          inserted,
          merged,
          conflictsResolved,
        });
      }
    }

    return res.json({
      success: true,
      message:
        restoreMode === 'merge'
          ? `Backup restored (${totalDocumentsRestored} records processed, ${totalConflictsResolved} conflicts auto-resolved)`
          : `Backup restored successfully (${details.length} collections, ${totalDocumentsRestored} documents)`,
      restoreMode,
      totalCollectionsRestored: details.length,
      totalDocumentsRestored,
      totalConflictsResolved,
      details,
    });
  } catch (error) {
    console.error('Database restore error:', error);
    return res.status(500).json({ message: 'Failed to restore database backup', error: error.message });
  }
};
