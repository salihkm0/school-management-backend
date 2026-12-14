// src/routes/appConfigRoutes.js
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { getAppVersion, updateAppVersion, getAppUpdateHistory, getSchoolContacts, updateSchoolContacts } = require('../controllers/appConfigController');
const { downloadDatabaseBackup, restoreDatabaseBackup } = require('../controllers/backupController');
const { protect, authorize } = require('../middleware/auth');

const uploadBackup = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed' || file.originalname.toLowerCase().endsWith('.zip')) {
      cb(null, true);
    } else {
      cb(new Error('Only .zip backup files are allowed'), false);
    }
  }
});

// Public / Authenticated — version check and key contacts
router.get('/version', getAppVersion);
router.get('/school-contacts', getSchoolContacts);

// Admin only — update version config & school contacts at runtime
router.put('/version', protect, authorize('admin'), updateAppVersion);
router.get('/history', protect, authorize('admin'), getAppUpdateHistory);
router.put('/school-contacts', protect, authorize('admin'), updateSchoolContacts);
router.get('/backup', protect, authorize('admin'), downloadDatabaseBackup);
router.post('/restore', protect, authorize('admin'), uploadBackup.single('backup'), restoreDatabaseBackup);

module.exports = router;
