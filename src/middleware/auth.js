const jwt = require('jsonwebtoken');
const User = require('../models/User');

const protect = async (req, res, next) => {
  try {
    let token;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      return res.status(401).json({ message: 'Not authorized, no token' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    // Handle Open Dashboard and Outsource Portal virtual users
    if (decoded.role === 'open' || decoded.role === 'outsource') {
      req.user = { id: decoded.id, role: decoded.role, email: decoded.email };
      return next();
    }

    const user = await User.findById(decoded.id).select('-password');

    if (!user) {
      return res.status(401).json({ message: 'User not found' });
    }

    if (!user.isActive) {
      return res.status(401).json({ message: 'Account disabled' });
    }

    // Track last active timestamp (throttled to once every 5 minutes)
    const now = new Date();
    if (!user.lastActive || (now - new Date(user.lastActive)) > 5 * 60 * 1000) {
      user.lastActive = now;
      User.updateOne({ _id: user._id }, { $set: { lastActive: now } }).catch(() => {});
    }

    req.user = user;
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token' });
    }
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired' });
    }
    res.status(401).json({ message: 'Not authorized' });
  }
};

const authorize = (...roles) => {
  return (req, res, next) => {
    // 'administration' role has super-admin powers and can access anything an 'admin' can
    const allowedRoles = [...roles];
    if (allowedRoles.includes('admin') && !allowedRoles.includes('administration')) {
      allowedRoles.push('administration');
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        message: `Role ${req.user.role} is not authorized to access this resource`
      });
    }
    next();
  };
};

const verifyRefreshToken = async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    
    if (!refreshToken) {
      return res.status(401).json({ message: 'Refresh token required' });
    }

    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    const user = await User.findById(decoded.id);

    if (!user || user.refreshToken !== refreshToken) {
      return res.status(401).json({ message: 'Invalid refresh token' });
    }

    if (user.refreshTokenExpire && new Date() > user.refreshTokenExpire) {
      return res.status(401).json({ message: 'Refresh token expired' });
    }

    // Track last active timestamp (throttled to once every 5 minutes)
    const now = new Date();
    if (!user.lastActive || (now - new Date(user.lastActive)) > 5 * 60 * 1000) {
      user.lastActive = now;
      User.updateOne({ _id: user._id }, { $set: { lastActive: now } }).catch(() => {});
    }

    req.user = user;
    next();
  } catch (error) {
    res.status(401).json({ message: 'Invalid refresh token' });
  }
};

module.exports = { protect, authorize, verifyRefreshToken };