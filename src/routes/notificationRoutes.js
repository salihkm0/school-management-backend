// const express = require('express');
// const router = express.Router();
// const { protect, authorize } = require('../middleware/auth');
// const {
//   sendToUser,
//   sendToClass,
//   sendToRole,
//   sendBulk,
//   sendExamNotification,
//   sendMarksNotification,
//   sendAttendanceNotification,
//   sendDutyNotification,
//   getUserNotifications,
//   markAsRead,
//   markAllAsRead,
//   deleteNotification
// } = require('../controllers/notificationController');

// // All routes require authentication
// router.use(protect);

// // User's own notifications
// router.get('/', getUserNotifications);
// router.put('/mark-all-read', markAllAsRead);
// router.put('/:id/read', markAsRead);
// router.delete('/:id', deleteNotification);

// // Staff can send marks and attendance notifications
// router.post('/marks', authorize('staff', 'admin'), sendMarksNotification);
// router.post('/attendance', authorize('staff', 'admin'), sendAttendanceNotification);

// // Admin only routes
// router.use(authorize('admin'));
// router.post('/user/:userId', sendToUser);
// router.post('/class/:classId', sendToClass);
// router.post('/role/:role', sendToRole);
// router.post('/bulk', sendBulk);
// router.post('/exam', sendExamNotification);
// router.post('/duty', sendDutyNotification);

// module.exports = router;


const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth');
const { uploadSingle } = require('../middleware/upload');
const {
  sendToUser,
  sendToClass,
  sendToRole,
  sendBulk,
  sendExamNotification,
  sendMarksNotification,
  sendAttendanceNotification,
  sendDutyNotification,
  getUserNotifications,
  getSentNotifications,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  registerFcmToken,
  unregisterFcmToken,
  sendTestPush,
  getStaffRecipients,
  sendToStaffGroup,
  getStandardParents,
  sendToStandard,
  uploadNotificationAttachment
} = require('../controllers/notificationController');

// FCM Token routes
router.post('/register-token', protect, registerFcmToken);
router.delete('/register-token', protect, unregisterFcmToken);

// User's own notifications
router.get('/', protect, getUserNotifications);
router.get('/sent', protect, getSentNotifications);
router.put('/mark-all-read', protect, markAllAsRead);
router.put('/:id/read', protect, markAsRead);
router.delete('/:id', protect, deleteNotification);

// Staff can send marks notifications
router.post('/marks', protect, authorize('staff', 'admin'), sendMarksNotification);

// Admin and Staff routes
router.post('/user/:userId', protect, authorize('admin', 'staff'), sendToUser);
router.post('/class/:classId', protect, authorize('admin', 'staff'), sendToClass);
router.post('/role/:role', protect, authorize('admin', 'staff'), sendToRole);
router.post('/bulk', protect, authorize('admin', 'staff'), sendBulk);
router.post('/exam', protect, authorize('admin', 'staff'), sendExamNotification);
router.post('/attendance', protect, authorize('admin', 'staff'), sendAttendanceNotification);
router.post('/duty', protect, authorize('admin', 'staff'), sendDutyNotification);

// Staff group notifications (Class Teachers, Teachers, All Staff)
router.get('/staff-recipients', protect, authorize('admin', 'staff'), getStaffRecipients);
router.post('/staff-group', protect, authorize('admin', 'staff'), sendToStaffGroup);

// Standard-wise parent notifications & circular attachment upload
router.get('/standard-parents', protect, authorize('admin', 'staff'), getStandardParents);
router.post('/standard', protect, authorize('admin', 'staff'), sendToStandard);
router.post('/upload-attachment', protect, authorize('admin', 'staff'), uploadSingle('document'), uploadNotificationAttachment);

router.post('/test-push', protect, authorize('admin'), sendTestPush);

module.exports = router;