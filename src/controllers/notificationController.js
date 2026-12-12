const mongoose = require('mongoose');
const Notification = require('../models/Notification');
const User = require('../models/User');
const Student = require('../models/Student');
const Class = require('../models/Class');
const Staff = require('../models/Staff');
const AcademicYear = require('../models/AcademicYear');
const { broadcastToUser, broadcastToClass, broadcastToRole } = require('../config/socket');
const fcmService = require('../services/fcmService');
const { getParentUsersByClass, getParentUsersByStudent } = require('../utils/parentResolver');

// Helper function
function getGrade(percentage) {
  if (percentage >= 90) return 'A+';
  if (percentage >= 80) return 'A';
  if (percentage >= 70) return 'B+';
  if (percentage >= 60) return 'B';
  if (percentage >= 50) return 'C+';
  if (percentage >= 40) return 'C';
  if (percentage >= 33) return 'D';
  return 'F';
}

// ==================== FCM TOKEN ROUTES ====================

// @desc    Register FCM token
// @route   POST /api/notifications/register-token
// @access  Private
exports.registerFcmToken = async (req, res) => {
  try {
    const { token, deviceInfo } = req.body;
    
    if (!token) {
      return res.status(400).json({ message: 'FCM token is required' });
    }

    // Virtual users (outsource, open, etc.) do not have MongoDB User records
    if (req.user?.role === 'outsource' || req.user?.role === 'open' || !mongoose.Types.ObjectId.isValid(req.user?.id)) {
      return res.json({ success: true, message: 'FCM token registration bypassed for virtual user' });
    }
    
    const result = await fcmService.registerToken(req.user.id, token, deviceInfo);
    
    if (result.success) {
      res.json({ success: true, message: 'FCM token registered successfully' });
    } else {
      res.status(500).json({ message: result.error });
    }
  } catch (error) {
    console.error('Error registering FCM token:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Unregister FCM token
// @route   DELETE /api/notifications/register-token
// @access  Private
exports.unregisterFcmToken = async (req, res) => {
  try {
    const { token } = req.body;
    
    if (!token) {
      return res.status(400).json({ message: 'FCM token is required' });
    }

    // Virtual users (outsource, open, etc.) do not have MongoDB User records
    if (req.user?.role === 'outsource' || req.user?.role === 'open' || !mongoose.Types.ObjectId.isValid(req.user?.id)) {
      return res.json({ success: true, message: 'FCM token unregistration bypassed for virtual user' });
    }
    
    const result = await fcmService.unregisterToken(req.user.id, token);
    
    if (result.success) {
      res.json({ success: true, message: 'FCM token unregistered successfully' });
    } else {
      res.status(500).json({ message: result.error });
    }
  } catch (error) {
    console.error('Error unregistering FCM token:', error);
    res.status(500).json({ message: error.message });
  }
};

// ==================== NOTIFICATION CRUD ROUTES ====================

const PARENT_EXCLUDED_TITLES = [
  'Subject Information Updated',
  'Subject Deactivation Notice',
  'New Subject Added',
  'New Subjects Added',
  'Class Information Updated',
  'Class Deactivation Notice'
];

// @desc    Get user's notifications
// @route   GET /api/notifications
// @access  Private
exports.getUserNotifications = async (req, res) => {
  try {
    const { page = 1, limit = 20, unreadOnly } = req.query;
    
    const query = { userId: req.user.id };
    if (unreadOnly === 'true') query.isRead = false;
    const todayIso = new Date().toISOString().split('T')[0];
    const notExpiredFilter = {
      $or: [
        { 'data.expiresAt': { $exists: false } },
        { 'data.expiresAt': null },
        { 'data.expiresAt': '' },
        { 'data.expiresAt': { $gte: todayIso } }
      ]
    };
    query.$and = [notExpiredFilter];
    if (req.user?.role === 'parent') {
      query.title = { $nin: PARENT_EXCLUDED_TITLES };
    }
    
    const notifications = await Notification.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .populate('senderId', 'name fullName email role')
      .lean();

    // Enrich sender details (e.g., Staff role / class teacher)
    const senderIds = notifications.map(n => n.senderId?._id).filter(Boolean);
    const senderStaffList = senderIds.length > 0
      ? await Staff.find({ userId: { $in: senderIds } }).select('userId name role isClassTeacher email').lean()
      : [];
    const senderStaffMap = new Map(senderStaffList.map(s => [s.userId.toString(), s]));

    const enrichedNotifications = notifications.map(n => {
      const sid = n.senderId?._id?.toString();
      const staff = sid ? senderStaffMap.get(sid) : null;
      return {
        ...n,
        senderDetails: n.senderId ? {
          name: staff?.name || n.senderId?.name || n.senderId?.fullName || n.data?.from || 'Admin',
          email: staff?.email || n.senderId?.email || '',
          role: n.senderId?.role || 'admin',
          staffRole: staff?.role || null
        } : {
          name: n.data?.from || 'System',
          email: '',
          role: 'system',
          staffRole: null
        }
      };
    });
    
    const total = await Notification.countDocuments(query);
    const unreadQuery = { 
      userId: req.user.id, 
      isRead: false,
      $and: [notExpiredFilter]
    };
    if (req.user?.role === 'parent') {
      unreadQuery.title = { $nin: PARENT_EXCLUDED_TITLES };
    }
    const unreadCount = await Notification.countDocuments(unreadQuery);
    
    res.json({
      success: true,
      data: enrichedNotifications,
      unreadCount,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Error getting user notifications:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get notifications sent by user
// @route   GET /api/notifications/sent
// @access  Private
exports.getSentNotifications = async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;
    
    const query = { senderId: req.user.id };
    
    const notifications = await Notification.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit))
      .populate('userId', 'name fullName email phone role')
      .lean();

    // Enrich staff details where recipient is staff
    const staffUserIds = notifications
      .map(n => n.userId?._id)
      .filter(Boolean);
    const staffList = staffUserIds.length > 0
      ? await Staff.find({ userId: { $in: staffUserIds } })
          .select('userId name role isClassTeacher contact email')
          .lean()
      : [];
    const staffByUserId = new Map(staffList.map(s => [s.userId.toString(), s]));

    const enrichedNotifications = notifications.map(n => {
      const uid = n.userId?._id?.toString();
      const staff = uid ? staffByUserId.get(uid) : null;
      return {
        ...n,
        recipientDetails: {
          name: staff?.name || n.userId?.name || n.userId?.fullName || 'User',
          email: staff?.email || n.userId?.email || '',
          phone: staff?.contact || n.userId?.phone || '',
          role: n.userId?.role || 'unknown',
          staffRole: staff?.role || null,
          isClassTeacher: Boolean(staff?.isClassTeacher)
        }
      };
    });
    
    const total = await Notification.countDocuments(query);
    
    res.json({
      success: true,
      data: enrichedNotifications,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error('Error getting sent notifications:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
exports.markAsRead = async (req, res) => {
  try {
    const { id } = req.params;
    
    const notification = await Notification.findOneAndUpdate(
      { _id: id, userId: req.user.id },
      { isRead: true, readAt: new Date() },
      { new: true }
    );
    
    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    
    res.json(notification);
  } catch (error) {
    console.error('Error marking notification as read:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Mark all notifications as read
// @route   PUT /api/notifications/mark-all-read
// @access  Private
exports.markAllAsRead = async (req, res) => {
  try {
    await Notification.updateMany(
      { userId: req.user.id, isRead: false },
      { isRead: true, readAt: new Date() }
    );
    
    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    console.error('Error marking all as read:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete notification
// @route   DELETE /api/notifications/:id
// @access  Private
exports.deleteNotification = async (req, res) => {
  try {
    const { id } = req.params;
    
    const notification = await Notification.findOneAndDelete({
      _id: id,
      userId: req.user.id
    });
    
    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }
    
    res.json({ message: 'Notification deleted successfully' });
  } catch (error) {
    console.error('Error deleting notification:', error);
    res.status(500).json({ message: error.message });
  }
};

// ==================== SEND NOTIFICATION ROUTES ====================

// @desc    Send notification to specific user
// @route   POST /api/notifications/user/:userId
// @access  Private/Admin
exports.sendToUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { title, message, type, data } = req.body;
    
    const notification = await Notification.create({
      senderId: req.user.id,
      userId,
      title,
      message,
      type: type || 'info',
      data
    });
    
    const notificationPayload = {
      id: notification._id,
      _id: notification._id,
      userId: userId,
      title,
      message,
      type: type || 'info',
      data,
      timestamp: notification.createdAt,
      createdAt: notification.createdAt,
      read: false,
      isRead: false,
    };
    
    broadcastToUser(userId, 'notification', notificationPayload);
    await fcmService.sendToUser(userId, title, message, {
      notificationId: notification._id.toString(),
      type: type || 'info',
      ...data
    });
    
    res.status(201).json({ 
      success: true, 
      message: 'Notification sent successfully',
      notification 
    });
  } catch (error) {
    console.error('Error sending to user:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send notification to class
// @route   POST /api/notifications/class/:classId
// @access  Private/Admin
exports.sendToClass = async (req, res) => {
  try {
    const { classId } = req.params;
    const { title, message, type, data } = req.body;
    
    // Resolve all parent user accounts for this class
    const { parentUserIds } = await getParentUsersByClass(classId);
    const parentIdSet = new Set(parentUserIds.map(id => id.toString()));
    
    const classItem = await Class.findById(classId).select('classTeacherId');
    if (classItem && classItem.classTeacherId) {
      parentIdSet.add(classItem.classTeacherId.toString());
    }
    
    const recipientIds = Array.from(parentIdSet);
    const notifications = [];
    for (const userId of recipientIds) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId,
        title,
        message,
        type: type || 'info',
        data: { ...data, classId }
      });
      notifications.push(notification);
      
      broadcastToUser(userId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: userId,
        title,
        message,
        type: type || 'info',
        data: { ...data, classId },
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(userId, title, message, {
        notificationId: notification._id.toString(),
        classId,
        type: type || 'info'
      });
    }
    
    broadcastToClass(classId, 'class:notification', {
      title,
      message,
      type: type || 'info',
      data,
      timestamp: new Date()
    });
    
    res.json({ 
      success: true, 
      message: `Notification sent to class (${notifications.length} recipients)`,
      count: notifications.length 
    });
  } catch (error) {
    console.error('Error sending to class:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send notification to role
// @route   POST /api/notifications/role/:role
// @access  Private/Admin
exports.sendToRole = async (req, res) => {
  try {
    const { role } = req.params;
    const { title, message, type, data } = req.body;
    
    const users = await User.find({ role, isActive: true });
    
    const notifications = [];
    for (const user of users) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId: user._id,
        title,
        message,
        type: type || 'info',
        data
      });
      notifications.push(notification);
      
      broadcastToUser(user._id, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: user._id,
        title,
        message,
        type: type || 'info',
        data,
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(user._id, title, message, {
        notificationId: notification._id.toString(),
        role,
        type: type || 'info'
      });
    }
    
    broadcastToRole(role, 'role:notification', {
      title,
      message,
      type: type || 'info',
      data,
      timestamp: new Date()
    });
    
    res.json({ 
      success: true, 
      message: `Notification sent to all ${role}s (${notifications.length} recipients)`,
      count: notifications.length 
    });
  } catch (error) {
    console.error('Error sending to role:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send bulk notifications
// @route   POST /api/notifications/bulk
// @access  Private/Admin
exports.sendBulk = async (req, res) => {
  try {
    const { userIds, title, message, type, data } = req.body;
    
    const notifications = [];
    for (const userId of userIds) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId,
        title,
        message,
        type: type || 'info',
        data
      });
      notifications.push(notification);
      
      broadcastToUser(userId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: userId,
        title,
        message,
        type: type || 'info',
        data,
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(userId, title, message, {
        notificationId: notification._id.toString(),
        type: type || 'info'
      });
    }
    
    res.json({ 
      success: true, 
      message: `Notifications sent to ${notifications.length} users`,
      notifications 
    });
  } catch (error) {
    console.error('Error sending bulk notification:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send exam notification
// @route   POST /api/notifications/exam
// @access  Private/Admin
exports.sendExamNotification = async (req, res) => {
  try {
    const { examId, examName, classIds, message, type } = req.body;
    
    const parentIdSet = new Set();
    for (const cId of (classIds || [])) {
      const { parentUserIds } = await getParentUsersByClass(cId);
      parentUserIds.forEach(id => parentIdSet.add(id.toString()));
    }
    
    const classes = await Class.find({ _id: { $in: classIds } }).select('classTeacherId');
    const teacherIds = [...new Set(classes.map(c => c.classTeacherId).filter(Boolean))];
    teacherIds.forEach(id => parentIdSet.add(id.toString()));
    
    const allUserIds = Array.from(parentIdSet);
    
    const notifications = [];
    for (const userId of allUserIds) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId,
        title: `Exam Update: ${examName}`,
        message,
        type: type || 'info',
        data: { examId, examName, classIds, link: '/exams' }
      });
      notifications.push(notification);
      
      broadcastToUser(userId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: userId,
        title: `Exam Update: ${examName}`,
        message,
        type: type || 'info',
        data: { examId, examName, classIds, link: '/exams' },
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(userId, `Exam Update: ${examName}`, message, {
        notificationId: notification._id.toString(),
        examId,
        examName,
        link: '/exams',
        type: type || 'info'
      });
    }
    
    res.json({
      success: true,
      message: `Exam notification sent to ${notifications.length} recipients`,
      count: notifications.length
    });
  } catch (error) {
    console.error('Error sending exam notification:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send marks notification
// @route   POST /api/notifications/marks
// @access  Private/Staff
exports.sendMarksNotification = async (req, res) => {
  try {
    let { studentId, studentName, examId, examName, subjectName, marksObtained, maxMarks, parentIds } = req.body;
    
    if (!parentIds || !Array.isArray(parentIds) || parentIds.length === 0) {
      parentIds = await getParentUsersByStudent(studentId);
    }
    
    const percentage = (marksObtained / maxMarks) * 100;
    const grade = getGrade(percentage);
    
    const notifications = [];
    for (const parentId of parentIds) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId: parentId,
        title: `Marks Updated: ${subjectName}`,
        message: `${studentName} scored ${marksObtained}/${maxMarks} (${percentage.toFixed(1)}%) in ${examName}`,
        type: percentage >= 40 ? 'success' : 'warning',
        data: { studentId, studentName, examId, examName, subjectName, marksObtained, maxMarks, percentage, grade, link: '/exams' }
      });
      notifications.push(notification);
      
      broadcastToUser(parentId, 'marks:updated', {
        studentId,
        studentName,
        examId,
        examName,
        subjectName,
        marksObtained,
        maxMarks,
        percentage,
        grade,
        notificationId: notification._id
      });
      
      broadcastToUser(parentId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: parentId,
        title: `Marks Updated: ${subjectName}`,
        message: `${studentName} scored ${marksObtained}/${maxMarks} in ${examName}`,
        type: percentage >= 40 ? 'success' : 'warning',
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(parentId, `Marks Updated: ${subjectName}`, 
        `${studentName} scored ${marksObtained}/${maxMarks} in ${examName}`, {
        notificationId: notification._id.toString(),
        type: 'marks',
        link: '/exams',
        studentId,
        examId
      });
    }
    
    res.json({
      success: true,
      message: `Marks notification sent to ${notifications.length} parents`
    });
  } catch (error) {
    console.error('Error sending marks notification:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send attendance notification
// @route   POST /api/notifications/attendance
// @access  Private/Staff
exports.sendAttendanceNotification = async (req, res) => {
  try {
    let { studentId, studentName, month, year, attendancePercentage, classId, parentIds } = req.body;
    
    if (!parentIds || !Array.isArray(parentIds) || parentIds.length === 0) {
      parentIds = await getParentUsersByStudent(studentId);
    }
    
    const monthName = new Date(year, month - 1).toLocaleString('default', { month: 'long' });
    const status = attendancePercentage >= 75 ? 'Good' : (attendancePercentage >= 60 ? 'Average' : 'Needs Improvement');
    
    const notifications = [];
    for (const parentId of parentIds) {
      const notification = await Notification.create({
      senderId: req.user.id,
        userId: parentId,
        title: `Attendance Report - ${monthName} ${year}`,
        message: `${studentName} has ${attendancePercentage.toFixed(1)}% attendance in ${monthName}. Status: ${status}`,
        type: attendancePercentage >= 75 ? 'success' : (attendancePercentage >= 60 ? 'warning' : 'error'),
        data: { studentId, studentName, month, year, attendancePercentage, classId, status, link: '/attendance' }
      });
      notifications.push(notification);
      
      broadcastToUser(parentId, 'attendance:updated', {
        studentId,
        studentName,
        month,
        year,
        attendancePercentage,
        status,
        notificationId: notification._id
      });
      
      broadcastToUser(parentId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId: parentId,
        title: `Attendance Report - ${monthName} ${year}`,
        message: `${studentName} has ${attendancePercentage.toFixed(1)}% attendance`,
        type: attendancePercentage >= 75 ? 'success' : (attendancePercentage >= 60 ? 'warning' : 'error'),
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });
      
      await fcmService.sendToUser(parentId, `Attendance Report - ${monthName} ${year}`, 
        `${studentName} has ${attendancePercentage.toFixed(1)}% attendance`, {
        notificationId: notification._id.toString(),
        type: 'attendance',
        link: '/attendance',
        studentId,
        classId
      });
    }
    
    res.json({
      success: true,
      message: `Attendance notification sent to ${notifications.length} parents`
    });
  } catch (error) {
    console.error('Error sending attendance notification:', error);
    res.status(500).json({ message: error.message });
  }
};

// @desc    Send duty notification
// @route   POST /api/notifications/duty
// @access  Private/Admin
exports.sendDutyNotification = async (req, res) => {
  try {
    const { staffId, staffName, className, dutyDate, dutyType, dutyId } = req.body;
    
    const staff = await User.findById(staffId);
    if (!staff) {
      return res.status(404).json({ message: 'Staff not found' });
    }
    
    const formattedDate = new Date(dutyDate).toLocaleDateString();
    const dutyTypeNames = {
      exam: 'Exam Duty',
      invigilation: 'Invigilation Duty',
      supervision: 'Supervision Duty',
      hall_monitor: 'Hall Monitor Duty',
      security: 'Security Duty'
    };
    
    const notification = await Notification.create({
      senderId: req.user.id,
      userId: staffId,
      title: `Duty Assignment: ${dutyTypeNames[dutyType] || 'Duty'}`,
      message: `You have been assigned ${dutyTypeNames[dutyType] || 'duty'} for ${className} on ${formattedDate}.`,
      type: 'info',
      data: { staffId, staffName, className, dutyDate, dutyType, dutyId, link: '/staff/dashboard' }
    });
    
    broadcastToUser(staffId, 'duty:assigned', {
      dutyId,
      className,
      dutyDate,
      dutyType,
      notificationId: notification._id
    });
    
    broadcastToUser(staffId, 'notification', {
      id: notification._id,
      _id: notification._id,
      userId: staffId,
      title: `Duty Assignment: ${dutyTypeNames[dutyType] || 'Duty'}`,
      message: `You have been assigned ${dutyTypeNames[dutyType] || 'duty'} for ${className} on ${formattedDate}.`,
      type: 'info',
      timestamp: notification.createdAt,
      createdAt: notification.createdAt,
      read: false,
      isRead: false
    });
    
    await fcmService.sendToUser(staffId, `Duty Assignment: ${dutyTypeNames[dutyType] || 'Duty'}`, 
      `You have been assigned duty for ${className} on ${formattedDate}`, {
      notificationId: notification._id.toString(),
      type: 'duty',
      link: '/staff/dashboard',
      dutyId,
      dutyType
    });
    
    res.json({
      success: true,
      message: 'Duty notification sent successfully',
      notification
    });
  } catch (error) {
    console.error('Error sending duty notification:', error);
    res.status(500).json({ message: error.message });
  }
};



// @desc    Send test push notification
// @route   POST /api/notifications/test-push
// @access  Public (for testing only)
exports.sendTestPush = async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: 'FCM token is required'
      });
    }

    const result = await fcmService.sendToDevice(
      token,
      'Test Notification 🚀',
      'Push notification working successfully!',
      {
        type: 'test',
        click_action: 'FLUTTER_NOTIFICATION_CLICK'
      }
    );

    if (result.success) {
      return res.json({
        success: true,
        message: 'Test push notification sent successfully',
        response: result.response
      });
    }

    return res.status(500).json({
      success: false,
      error: result.error
    });

  } catch (error) {
    console.error('Test push error:', error);

    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// ==================== STAFF GROUP NOTIFICATIONS ====================

async function resolveStaffGroupRecipients(group) {
  const recipientMap = new Map();

  if (group === 'class_teachers') {
    const currentYear = await AcademicYear.findOne({ isCurrent: true }).select('_id').lean();
    const classQuery = { isActive: true, classTeacherId: { $ne: null } };
    if (currentYear?._id) {
      classQuery.academicYearId = currentYear._id;
    }

    const classes = await Class.find(classQuery)
      .select('name section displayName classTeacherId')
      .populate('classTeacherId', 'name email contact role userId isActive')
      .lean();

    for (const cls of classes) {
      const ct = cls.classTeacherId;
      if (!ct || !ct.userId || ct.isActive === false) continue;
      const uid = ct.userId.toString();
      const classLabel = cls.displayName || `${cls.name} ${cls.section || ''}`.trim();

      if (!recipientMap.has(uid)) {
        recipientMap.set(uid, {
          _id: uid,
          name: ct.name,
          email: ct.email || '',
          phone: ct.contact || '',
          role: ct.role || 'teacher',
          classes: [classLabel]
        });
      } else {
        const existing = recipientMap.get(uid);
        if (!existing.classes.includes(classLabel)) {
          existing.classes.push(classLabel);
        }
      }
    }

    // Also include staff flagged as isClassTeacher if not already in map
    const flaggedClassTeachers = await Staff.find({
      isClassTeacher: true,
      isActive: { $ne: false },
      userId: { $ne: null }
    }).select('name email contact role userId').lean();

    for (const st of flaggedClassTeachers) {
      const uid = st.userId.toString();
      if (!recipientMap.has(uid)) {
        recipientMap.set(uid, {
          _id: uid,
          name: st.name,
          email: st.email || '',
          phone: st.contact || '',
          role: st.role || 'teacher',
          classes: []
        });
      }
    }
  } else if (group === 'teachers') {
    const teachers = await Staff.find({
      role: 'teacher',
      isActive: { $ne: false },
      userId: { $ne: null }
    }).select('name email contact role userId').lean();

    for (const t of teachers) {
      const uid = t.userId.toString();
      if (!recipientMap.has(uid)) {
        recipientMap.set(uid, {
          _id: uid,
          name: t.name,
          email: t.email || '',
          phone: t.contact || '',
          role: t.role || 'teacher',
          classes: []
        });
      }
    }
  } else if (group === 'all_staff') {
    const staffDocs = await Staff.find({
      isActive: { $ne: false },
      userId: { $ne: null }
    }).select('name email contact role userId').lean();

    for (const s of staffDocs) {
      const uid = s.userId.toString();
      if (!recipientMap.has(uid)) {
        recipientMap.set(uid, {
          _id: uid,
          name: s.name,
          email: s.email || '',
          phone: s.contact || '',
          role: s.role || 'staff',
          classes: []
        });
      }
    }

    // Include any active User with role='staff' who might not have a Staff document linked
    const staffUsers = await User.find({ role: 'staff', isActive: true })
      .select('name email phone role')
      .lean();

    for (const u of staffUsers) {
      const uid = u._id.toString();
      if (!recipientMap.has(uid)) {
        recipientMap.set(uid, {
          _id: uid,
          name: u.name,
          email: u.email || '',
          phone: u.phone || '',
          role: u.role || 'staff',
          classes: []
        });
      }
    }
  }

  return Array.from(recipientMap.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  );
}

// @desc    Get recipients for a staff group (class_teachers, teachers, all_staff)
// @route   GET /api/notifications/staff-recipients
// @access  Private/Admin
exports.getStaffRecipients = async (req, res) => {
  try {
    const { group } = req.query;
    if (!['class_teachers', 'teachers', 'all_staff'].includes(group)) {
      return res.status(400).json({ success: false, message: 'Invalid staff group' });
    }

    const recipients = await resolveStaffGroupRecipients(group);
    res.json({
      success: true,
      group,
      count: recipients.length,
      data: recipients
    });
  } catch (error) {
    console.error('Error getting staff recipients:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Send notification to a staff group (class_teachers, teachers, all_staff)
// @route   POST /api/notifications/staff-group
// @access  Private/Admin
exports.sendToStaffGroup = async (req, res) => {
  try {
    const { group, userIds, title, message, type, data } = req.body;

    if (!['class_teachers', 'teachers', 'all_staff'].includes(group)) {
      return res.status(400).json({ success: false, message: 'Invalid staff group' });
    }

    let targetUserIds = [];
    if (Array.isArray(userIds) && userIds.length > 0) {
      targetUserIds = [...new Set(userIds.filter(Boolean).map(id => id.toString()))];
    } else {
      const recipients = await resolveStaffGroupRecipients(group);
      targetUserIds = recipients.map(r => r._id);
    }

    if (targetUserIds.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'No active recipients found for the selected group'
      });
    }

    const notifications = [];
    for (const userId of targetUserIds) {
      const notification = await Notification.create({
        senderId: req.user.id,
        userId,
        title,
        message,
        type: type || 'info',
        data: { ...data, targetGroup: group }
      });
      notifications.push(notification);

      broadcastToUser(userId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId,
        title,
        message,
        type: type || 'info',
        data: notification.data,
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });

      await fcmService.sendToUser(userId, title, message, {
        notificationId: notification._id.toString(),
        targetGroup: group,
        type: type || 'info'
      });
    }

    const groupLabels = {
      class_teachers: 'Class Teachers',
      teachers: 'Teachers',
      all_staff: 'All Staff'
    };

    res.json({
      success: true,
      message: `Notification sent to ${notifications.length} ${groupLabels[group]}`,
      count: notifications.length
    });
  } catch (error) {
    console.error('Error sending to staff group:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// ==================== STANDARD PARENTS & ATTACHMENT ====================

async function resolveStandardParents(standard) {
  const currentYear = await AcademicYear.findOne({ isCurrent: true }).select('_id').lean();
  const classQuery = { name: String(standard).trim(), isActive: true };
  if (currentYear?._id) {
    classQuery.academicYearId = currentYear._id;
  }

  const classes = await Class.find(classQuery).select('_id name section displayName').lean();
  const parentMap = new Map();

  for (const cls of classes) {
    const parentUsers = await getParentUsersByClass(cls._id);
    const classLabel = cls.displayName || `${cls.name} ${cls.section || ''}`.trim();
    for (const p of parentUsers) {
      const uid = (p._id || p.id)?.toString();
      if (!uid) continue;
      if (!parentMap.has(uid)) {
        parentMap.set(uid, {
          ...p,
          _id: uid,
          classes: [classLabel]
        });
      } else {
        const existing = parentMap.get(uid);
        if (!existing.classes.includes(classLabel)) {
          existing.classes.push(classLabel);
        }
        if (p.studentNames) {
          existing.studentNames = [...new Set([...(existing.studentNames || []), ...p.studentNames])];
        }
      }
    }
  }

  return Array.from(parentMap.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  );
}

// @desc    Get parents for an entire standard (e.g. 8, 9, 10)
// @route   GET /api/notifications/standard-parents
// @access  Private/Admin/Staff
exports.getStandardParents = async (req, res) => {
  try {
    const { standard } = req.query;
    if (!standard) {
      return res.status(400).json({ success: false, message: 'Standard is required' });
    }
    const parents = await resolveStandardParents(standard);
    res.json({
      success: true,
      standard,
      count: parents.length,
      data: parents
    });
  } catch (error) {
    console.error('Error getting standard parents:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Send notification to all parents of a standard
// @route   POST /api/notifications/standard
// @access  Private/Admin/Staff
exports.sendToStandard = async (req, res) => {
  try {
    const { standard, userIds, title, message, type, data } = req.body;
    if (!standard) {
      return res.status(400).json({ success: false, message: 'Standard is required' });
    }

    let targetUserIds = [];
    if (Array.isArray(userIds) && userIds.length > 0) {
      targetUserIds = [...new Set(userIds.filter(Boolean).map(id => id.toString()))];
    } else {
      const parents = await resolveStandardParents(standard);
      targetUserIds = parents.map(p => p._id);
    }

    if (targetUserIds.length === 0) {
      return res.status(404).json({
        success: false,
        message: `No active parents found for Standard ${standard}`
      });
    }

    const enrichedData = {
      ...data,
      targetGroup: 'standard_parents',
      standardName: `Standard ${standard}`
    };

    const notifications = [];
    for (const userId of targetUserIds) {
      const notification = await Notification.create({
        senderId: req.user.id,
        userId,
        title,
        message,
        type: type || 'info',
        data: enrichedData
      });
      notifications.push(notification);

      broadcastToUser(userId, 'notification', {
        id: notification._id,
        _id: notification._id,
        userId,
        title,
        message,
        type: type || 'info',
        data: notification.data,
        timestamp: notification.createdAt,
        createdAt: notification.createdAt,
        read: false,
        isRead: false
      });

      await fcmService.sendToUser(userId, title, message, {
        notificationId: notification._id.toString(),
        targetGroup: 'standard_parents',
        standard: String(standard),
        type: type || 'info'
      });
    }

    res.json({
      success: true,
      message: `Notification sent to ${notifications.length} parents in Standard ${standard}`,
      count: notifications.length
    });
  } catch (error) {
    console.error('Error sending to standard:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Upload circular/attachment for notification
// @route   POST /api/notifications/upload-attachment
// @access  Private/Admin/Staff
exports.uploadNotificationAttachment = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }
    const relativePath = `/uploads/documents/${req.file.filename}`;
    res.json({
      success: true,
      data: {
        url: relativePath,
        filename: req.file.filename,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        size: req.file.size
      }
    });
  } catch (error) {
    console.error('Error uploading notification attachment:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};