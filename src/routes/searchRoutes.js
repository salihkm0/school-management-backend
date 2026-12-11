const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth');
const searchController = require('../controllers/searchController');

// All search routes are protected
router.use(protect);

router.get('/', authorize('admin', 'staff', 'administration'), searchController.globalSearch);

module.exports = router;
