// controllers/studentController.js
const Student = require('../models/Student');
const Class = require('../models/Class');
const AcademicYear = require('../models/AcademicYear');
const User = require('../models/User');
const Mark = require('../models/Mark');
const { Exam } = require('../models/Exam');
const Attendance = require('../models/Attendance');
const Notification = require('../models/Notification');
const SamboornaImportService = require('../services/samboornaImportService');
const { broadcastToClass, broadcastToUser, broadcastToRole } = require('../config/socket');
const { parseCSV, parseExcel } = require('../services/excelService');
const { sortStudents } = require('../utils/studentSorter');
const { calculateGradeFromPercentage } = require('../services/gradingService');
const path = require('path');
const fs = require('fs');

async function sendStudentNotification(student, title, message, type, data) {
  for (const parentId of student.parentIds) {
    const notification = await Notification.create({
      userId: parentId,
      title,
      message,
      type,
      data: { ...data, studentId: student._id, studentName: student.fullName }
    });
    
    broadcastToUser(parentId, 'notification', {
      id: notification._id,
      title,
      message,
      type,
      data: notification.data,
      timestamp: notification.createdAt,
      read: false
    });
  }
}

exports.getStudents = async (req, res) => {
  try {
    const { classId, academicYearId, status, page = 1, limit = 20, search, standard } = req.query;
    
    const query = { isActive: true };
    if (classId) query.classId = classId;
    if (academicYearId) query.academicYearId = academicYearId;
    if (standard && standard !== 'all') query.className = standard;
    if (status && status !== 'all') {
      query.status = status;
    } else if (!status) {
      query.status = 'active';
    }
    if (search) {
      const trimmed = search.trim();
      const escaped = trimmed.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const searchRegex = { $regex: escaped, $options: 'i' };
      query.$or = [
        { fullName: searchRegex },
        { fullNameMalayalam: searchRegex },
        { studentCode: searchRegex },
        { admissionNo: searchRegex },
        { rollNumber: searchRegex },
        { phoneNumber: searchRegex }
      ];
    }

    let studentsQuery = Student.find(query)
      .populate('classId', 'name section displayName studentSortPreference')
      .populate('academicYearId', 'year name')
      .populate('parentIds', 'fullName email phone');

    const isAll = limit === 'all' || parseInt(limit) >= 10000;
    const parsedLimit = isAll ? 100000 : parseInt(limit);
    const parsedPage = isAll ? 1 : parseInt(page);

    if (classId) {
      const classObj = await Class.findById(classId);
      const sortPreference = classObj?.studentSortPreference || 'alphabetic';
      const allStudentsInClass = await studentsQuery;
      const sortedStudents = sortStudents(allStudentsInClass, sortPreference);
      
      const total = sortedStudents.length;
      const paginatedStudents = isAll ? sortedStudents : sortedStudents.slice((parsedPage - 1) * parsedLimit, parsedPage * parsedLimit);

      return res.json({
        data: paginatedStudents,
        pagination: {
          total,
          page: parsedPage,
          limit: isAll ? total : parsedLimit,
          pages: isAll ? 1 : Math.ceil(total / parsedLimit)
        }
      });
    }

    const totalCount = await Student.countDocuments(query);
    let finalQuery = studentsQuery.sort({ className: 1, division: 1, fullName: 1 });
    if (!isAll) {
      finalQuery = finalQuery.skip((parsedPage - 1) * parsedLimit).limit(parsedLimit);
    }
    const students = await finalQuery;

    res.json({
      success: true,
      data: students,
      pagination: {
        page: parsedPage,
        limit: isAll ? totalCount : parsedLimit,
        total: totalCount,
        pages: isAll ? 1 : Math.ceil(totalCount / parsedLimit)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id)
      .populate('classId', 'name section displayName classTeacherName')
      .populate('academicYearId', 'year name')
      .populate('parentIds', 'fullName email phone')
      .populate('firstLanguagePaper1', 'name code department')
      .populate('firstLanguagePaper2', 'name code department')
      .populate('thirdLanguage', 'name code department')
      .populate('additionalLanguage', 'name code department');

    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    res.json(student);
  } catch (error) {
    console.error('Error in getStudent:', error);
    res.status(500).json({ message: error.message });
  }
};

const cleanEmptyObjectIds = (data) => {
  const objectIdFields = ['classId', 'academicYearId', 'firstLanguagePaper1', 'firstLanguagePaper2', 'thirdLanguage', 'additionalLanguage'];
  objectIdFields.forEach(field => {
    if (data[field] === "") {
      data[field] = null;
    }
  });
  return data;
};

exports.createStudent = async (req, res) => {
  try {
    const studentData = cleanEmptyObjectIds({ ...req.body });
    
    if (studentData.classId) {
      const classInfo = await Class.findById(studentData.classId);
      if (classInfo) {
        studentData.academicYearId = classInfo.academicYearId;
        studentData.className = classInfo.name;
        studentData.division = classInfo.section;
      }
    }

    const student = await Student.create(studentData);

    if (student.classId) {
      await Class.findByIdAndUpdate(student.classId, {
        $inc: { studentCount: 1 }
      });
    }

    broadcastToClass(student.classId, 'student:added', {
      studentId: student._id,
      studentName: student.fullName,
      className: student.className,
      timestamp: new Date()
    });

    broadcastToRole('admin', 'student:added', {
      studentId: student._id,
      studentName: student.fullName,
      classId: student.classId,
      timestamp: new Date()
    });

    res.status(201).json(student);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateStudent = async (req, res) => {
  try {
    const oldStudent = await Student.findById(req.params.id);
    if (!oldStudent) {
      return res.status(404).json({ message: 'Student not found' });
    }

    cleanEmptyObjectIds(req.body);

    const student = await Student.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true, runValidators: true }
    );

    if (oldStudent.classId?.toString() !== student.classId?.toString()) {
      if (oldStudent.classId) {
        await Class.findByIdAndUpdate(oldStudent.classId, {
          $inc: { studentCount: -1 }
        });
        broadcastToClass(oldStudent.classId, 'student:removed', {
          studentId: student._id,
          studentName: student.fullName
        });
      }
      
      if (student.classId) {
        const newClass = await Class.findById(student.classId);
        student.academicYearId = newClass.academicYearId;
        student.className = newClass.name;
        student.division = newClass.section;
        await student.save();
        
        await Class.findByIdAndUpdate(student.classId, {
          $inc: { studentCount: 1 }
        });
        
        broadcastToClass(student.classId, 'student:added', {
          studentId: student._id,
          studentName: student.fullName
        });
      }
    }

    student.parentIds?.forEach(parentId => {
      broadcastToUser(parentId, 'student:updated', {
        studentId: student._id,
        studentName: student.fullName,
        classId: student.classId,
        changes: req.body
      });
    });

    res.json(student);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.deleteStudent = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    student.status = 'discontinued';
    student.isActive = false;
    await student.save();

    if (student.classId) {
      await Class.findByIdAndUpdate(student.classId, {
        $inc: { studentCount: -1 }
      });
    }

    broadcastToClass(student.classId, 'student:removed', {
      studentId: student._id,
      studentName: student.fullName
    });

    await sendStudentNotification(
      student,
      'Student Status Updated',
      `${student.fullName} has been discontinued from the school.`,
      'warning',
      { status: 'discontinued' }
    );

    res.json({ message: 'Student deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// In studentController.js - update the importStudentsFromSamboorna function

exports.importStudentsFromSamboorna = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const { academicYearId } = req.body;
    if (!academicYearId) {
      return res.status(400).json({ message: 'Academic year ID is required' });
    }

    const academicYear = await AcademicYear.findById(academicYearId);
    if (!academicYear) {
      return res.status(404).json({ message: 'Academic year not found' });
    }

    const importService = new SamboornaImportService(
      academicYearId,
      req.user._id,
      {
        autoCreateClasses: req.body.autoCreateClasses !== false,
        updateExistingStudents: req.body.updateExistingStudents !== false,
        batchSize: parseInt(req.body.batchSize) || 100
      }
    );

    // Use importFile instead of importFromCSV
    const result = await importService.importFile(
      req.file.path,
      req.file.originalname
    );

    // Clean up uploaded file
    fs.unlinkSync(req.file.path);

    broadcastToRole('admin', 'students:imported', {
      batchId: result.batchId,
      total: result.statistics.successfulInserts,
      updated: result.statistics.updatedRecords,
      failed: result.statistics.failedRecords,
      classesCreated: result.statistics.classesCreated,
      timestamp: new Date()
    });

    res.json({
      success: true,
      message: `Imported ${result.statistics.successfulInserts} students, updated ${result.statistics.updatedRecords}, failed ${result.statistics.failedRecords}`,
      data: result
    });
  } catch (error) {
    if (req.file) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ message: error.message });
  }
};

exports.importStudents = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    const { academicYearId, classId } = req.body;

    const filePath = req.file.path;
    const fileExt = path.extname(req.file.originalname).toLowerCase();
    
    let studentsData;
    if (fileExt === '.csv') {
      studentsData = await parseCSV(filePath);
    } else if (['.xlsx', '.xls'].includes(fileExt)) {
      studentsData = await parseExcel(filePath);
    } else {
      return res.status(400).json({ message: 'Invalid file format' });
    }

    const results = {
      success: [],
      failed: []
    };

    for (const data of studentsData) {
      try {
        let targetClassId = classId;
        let targetAcademicYearId = academicYearId;

        if (!targetClassId && data.className) {
          const classModel = await Class.findOne({ 
            name: data.className,
            academicYearId: targetAcademicYearId 
          });
          if (classModel) {
            targetClassId = classModel._id;
          }
        }

        if (!targetClassId) {
          results.failed.push({ data, error: 'Class not found' });
          continue;
        }

        const classInfo = await Class.findById(targetClassId);
        
        const student = await Student.create({
          ...data,
          classId: targetClassId,
          academicYearId: classInfo.academicYearId,
          className: classInfo.name,
          division: classInfo.section,
          dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : undefined,
          admissionDate: data.admissionDate ? new Date(data.admissionDate) : new Date(),
          status: 'active'
        });

        await Class.findByIdAndUpdate(targetClassId, {
          $inc: { studentCount: 1 }
        });

        results.success.push(student);
      } catch (error) {
        results.failed.push({ data, error: error.message });
      }
    }

    fs.unlinkSync(filePath);

    broadcastToRole('admin', 'students:imported', {
      total: results.success.length,
      failed: results.failed.length,
      timestamp: new Date()
    });

    res.json({
      message: `Imported ${results.success.length} students, ${results.failed.length} failed`,
      results
    });
  } catch (error) {
    if (req.file) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ message: error.message });
  }
};

exports.getImportBatchStatus = async (req, res) => {
  try {
    const ImportBatch = require('../models/ImportBatch');
    const batch = await ImportBatch.findById(req.params.batchId)
      .populate('importedBy', 'name email')
      .populate('academicYearId', 'year name');
    
    if (!batch) {
      return res.status(404).json({ message: 'Import batch not found' });
    }

    res.json(batch);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getImportHistory = async (req, res) => {
  try {
    const ImportBatch = require('../models/ImportBatch');
    const { academicYearId, page = 1, limit = 20 } = req.query;
    
    const query = {};
    if (academicYearId) query.academicYearId = academicYearId;

    const batches = await ImportBatch.find(query)
      .populate('importedBy', 'name email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await ImportBatch.countDocuments(query);

    res.json({
      success: true,
      data: batches,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.promoteStudents = async (req, res) => {
  try {
    const { fromClassId, toClassId, studentStatuses, newAcademicYearId } = req.body;
    
    const fromClass = await Class.findById(fromClassId);
    const toClass = await Class.findById(toClassId);

    if (!fromClass || !toClass) {
      return res.status(404).json({ message: 'Class not found' });
    }

    const targetAcademicYearId = newAcademicYearId || toClass.academicYearId;
    const students = await Student.find({ classId: fromClassId, status: 'active' });
    const results = [];

    for (const student of students) {
      const status = studentStatuses[student._id] || 'active';
      let newClassId = fromClassId;
      let newStatus = status;
      let newAcademicYear = student.academicYearId;

      switch (status) {
        case 'passed':
          newClassId = toClassId;
          newStatus = 'active';
          newAcademicYear = targetAcademicYearId;
          break;
        case 'failed':
          newClassId = fromClassId;
          newStatus = 'active';
          break;
        case 'completed':
          newStatus = 'completed';
          break;
        case 'discontinued':
          newStatus = 'discontinued';
          break;
        case 'transferred':
          newStatus = 'transferred';
          break;
      }

      student.classId = newClassId;
      student.status = newStatus;
      student.academicYearId = newAcademicYear;
      
      const newClass = await Class.findById(newClassId);
      student.className = newClass.name;
      student.division = newClass.section;
      
      await student.save();

      results.push({
        studentId: student._id,
        studentName: student.fullName,
        fromClass: fromClassId,
        toClass: newClassId,
        status: newStatus
      });

      await sendStudentNotification(
        student,
        'Student Promotion Update',
        `${student.fullName} has been ${status === 'passed' ? 'promoted' : status === 'completed' ? 'completed the academic year' : status}`,
        status === 'passed' ? 'success' : 'info',
        { fromClass: fromClass.name, toClass: toClass.name, status: newStatus }
      );
    }

    await Class.findByIdAndUpdate(fromClassId, {
      $inc: { studentCount: -students.length }
    });
    
    const promotedCount = results.filter(r => r.toClass === toClassId).length;
    await Class.findByIdAndUpdate(toClassId, {
      $inc: { studentCount: promotedCount }
    });

    broadcastToClass(fromClassId, 'students:promoted', {
      promotedCount,
      results: results.slice(0, 10)
    });

    broadcastToRole('admin', 'students:promoted', {
      fromClass: fromClass.name,
      toClass: toClass.name,
      totalStudents: students.length,
      promotedCount,
      timestamp: new Date()
    });

    res.json({
      message: `${students.length} students processed`,
      results
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getStudentsByClass = async (req, res) => {
  try {
    const classId = req.params.classId;
    const classObj = await Class.findById(classId);
    const sortPreference = classObj?.studentSortPreference || 'alphabetic';

    const students = await Student.find({ 
      classId,
      isActive: true 
    })
      .select('fullName studentCode admissionNo rollNumber status gender photoUrl');

    const sortedStudents = sortStudents(students, sortPreference);

    res.json(sortedStudents);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getStudentMarks = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    const marks = await Mark.find({
      $or: [
        { studentId: student._id },
        { studentCode: student.studentCode },
        { admissionNo: student.admissionNo }
      ]
    })
      .populate('examId', 'name displayName term academicYear examType')
      .sort({ createdAt: -1 });

    // Flatten the marks to extract individual subject entries
    const flattenedMarks = [];
    
    marks.forEach(markDocument => {
      // Check if marks are stored in subjects array (new structure)
      if (markDocument.subjects && Array.isArray(markDocument.subjects)) {
        markDocument.subjects.forEach(subject => {
          flattenedMarks.push({
            _id: markDocument._id,
            examId: markDocument.examId,
            examName: markDocument.examName,
            examType: markDocument.examType,
            term: markDocument.term,
            classId: markDocument.classId,
            className: markDocument.className,
            academicYearId: markDocument.academicYearId,
            academicYear: markDocument.academicYear,
            studentId: markDocument.studentId,
            studentName: markDocument.studentName,
            studentCode: markDocument.studentCode,
            admissionNo: markDocument.admissionNo,
            subjectId: subject.subjectId,
            subjectName: subject.subjectName,
            subjectCode: subject.subjectCode,
            theoryScore: subject.theoryScore || 0,
            practicalScore: subject.practicalScore || 0,
            ceScore: subject.ceScore || subject.ceMarks || 0,
            totalScore: subject.totalScore || ((subject.theoryScore || 0) + (subject.practicalScore || 0) + (subject.ceScore || subject.ceMarks || 0)),
            maxMarks: subject.maxMarks || 100,
            passingMarks: subject.passingMarks || 40,
            percentage: subject.percentage || (subject.maxMarks > 0 ? (((subject.totalScore || ((subject.theoryScore || 0) + (subject.practicalScore || 0) + (subject.ceScore || subject.ceMarks || 0))) / subject.maxMarks) * 100) : 0),
            grade: subject.grade || 'E',
            remarks: subject.remarks || '',
            isAbsent: subject.isAbsent || false,
            status: markDocument.status,
            isFinalized: markDocument.isFinalized,
            enteredAt: markDocument.enteredAt,
            lastUpdatedAt: markDocument.lastUpdatedAt,
            createdAt: markDocument.createdAt,
            updatedAt: markDocument.updatedAt
          });
        });
      } else {
        // Legacy structure - single subject per document
        flattenedMarks.push({
          ...markDocument.toObject(),
          theoryScore: markDocument.theoryScore || 0,
          practicalScore: markDocument.practicalScore || 0,
          totalScore: markDocument.totalScore || markDocument.totalMarks || 0,
          maxMarks: markDocument.maxMarks || 0
        });
      }
    });

    // Calculate analytics from flattened marks
    const analytics = {
      subjectWise: {},
      termWise: {},
      examWise: {},
      overall: {
        totalMarks: 0,
        totalMaxMarks: 0,
        averagePercentage: 0,
        totalSubjects: 0,
        examsCount: new Set()
      }
    };

    flattenedMarks.forEach(mark => {
      const subjectName = mark.subjectName || 'Unknown Subject';
      const examId = mark.examId?._id?.toString() || mark.examId?.toString();
      const term = mark.term || 'unknown';
      
      // Subject-wise analytics
      if (!analytics.subjectWise[subjectName]) {
        analytics.subjectWise[subjectName] = {
          totalMarks: 0,
          totalMaxMarks: 0,
          count: 0,
          averagePercentage: 0
        };
      }
      analytics.subjectWise[subjectName].totalMarks += mark.totalScore || 0;
      analytics.subjectWise[subjectName].totalMaxMarks += mark.maxMarks || 0;
      analytics.subjectWise[subjectName].count++;
      
      // Term-wise analytics
      if (!analytics.termWise[term]) {
        analytics.termWise[term] = {
          totalMarks: 0,
          totalMaxMarks: 0,
          count: 0,
          averagePercentage: 0
        };
      }
      analytics.termWise[term].totalMarks += mark.totalScore || 0;
      analytics.termWise[term].totalMaxMarks += mark.maxMarks || 0;
      analytics.termWise[term].count++;
      
      // Exam-wise analytics
      if (examId && mark.examId) {
        const examName = mark.examName || mark.examId?.name || 'Unknown Exam';
        if (!analytics.examWise[examId]) {
          analytics.examWise[examId] = {
            examId: examId,
            examName: examName,
            examType: mark.examType || mark.examId?.examType || 'regular',
            term: term,
            totalMarks: 0,
            totalMaxMarks: 0,
            count: 0,
            subjects: []
          };
        }
        analytics.examWise[examId].totalMarks += mark.totalScore || 0;
        analytics.examWise[examId].totalMaxMarks += mark.maxMarks || 0;
        analytics.examWise[examId].count++;
        analytics.examWise[examId].subjects.push({
          subjectId: mark.subjectId,
          subjectName: subjectName,
          subjectCode: mark.subjectCode || '',
          theoryScore: mark.theoryScore !== undefined && mark.theoryScore !== null ? mark.theoryScore : 0,
          practicalScore: mark.practicalScore !== undefined && mark.practicalScore !== null ? mark.practicalScore : 0,
          ceScore: mark.ceScore !== undefined && mark.ceScore !== null ? mark.ceScore : 0,
          totalScore: mark.totalScore !== undefined && mark.totalScore !== null ? mark.totalScore : 0,
          maxMarks: mark.maxMarks || 0,
          passingMarks: mark.passingMarks || 40,
          percentage: mark.percentage !== undefined && mark.percentage !== null ? mark.percentage : (mark.maxMarks > 0 ? ((mark.totalScore / mark.maxMarks) * 100) : 0),
          grade: mark.grade || 'E',
          remarks: mark.remarks || '',
          isAbsent: mark.isAbsent || false
        });
      }
      
      // Overall analytics
      analytics.overall.totalMarks += mark.totalScore || 0;
      analytics.overall.totalMaxMarks += mark.maxMarks || 0;
      analytics.overall.totalSubjects++;
      if (examId) analytics.overall.examsCount.add(examId);
    });

    // Calculate percentages
    if (analytics.overall.totalMaxMarks > 0) {
      analytics.overall.averagePercentage = 
        (analytics.overall.totalMarks / analytics.overall.totalMaxMarks) * 100;
    }
    analytics.overall.examsCount = analytics.overall.examsCount.size;

    Object.keys(analytics.subjectWise).forEach(subject => {
      const subj = analytics.subjectWise[subject];
      if (subj.totalMaxMarks > 0) {
        subj.averagePercentage = (subj.totalMarks / subj.totalMaxMarks) * 100;
      }
    });

    Object.keys(analytics.termWise).forEach(term => {
      const termData = analytics.termWise[term];
      if (termData.totalMaxMarks > 0) {
        termData.averagePercentage = (termData.totalMarks / termData.totalMaxMarks) * 100;
      }
    });

    Object.keys(analytics.examWise).forEach(examId => {
      const examData = analytics.examWise[examId];
      if (examData.totalMaxMarks > 0) {
        examData.percentage = parseFloat(((examData.totalMarks / examData.totalMaxMarks) * 100).toFixed(2));
      } else {
        examData.percentage = 0;
      }
    });

    res.json({
      success: true,
      marks: flattenedMarks,
      analytics,
      summary: {
        totalExams: analytics.overall.examsCount,
        totalSubjects: analytics.overall.totalSubjects,
        overallPercentage: analytics.overall.averagePercentage.toFixed(2),
        totalMarksObtained: analytics.overall.totalMarks,
        totalMaxMarks: analytics.overall.totalMaxMarks
      }
    });
  } catch (error) {
    console.error('Error in getStudentMarks:', error);
    res.status(500).json({ message: error.message });
  }
};


exports.getStudentAcademicInfo = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id)
      .populate('firstLanguagePaper1', 'name code')
      .populate('firstLanguagePaper2', 'name code')
      .populate('thirdLanguage', 'name code')
      .populate('additionalLanguage', 'name code')
      .populate({
        path: 'classId',
        select: 'name section displayName medium subjects',
        populate: { path: 'subjects.subjectId', select: 'name code' }
      })
      .populate('academicYearId', 'year name');

    if (!student) {
      return res.status(404).json({ message: 'Student not found' });
    }

    res.json({
      success: true,
      data: {
        admissionNo: student.admissionNo,
        admissionDate: student.admissionDate,
        className: student.className || student.classId?.displayName || student.classId?.name,
        division: student.division || student.classId?.section,
        rollNumber: student.rollNumber,
        status: student.status,
        instructionMedium: student.instructionMedium || student.classId?.medium || 'Malayalam',
        academicYear: student.academicYearId?.year || student.academicYearId?.name || '',
        firstLanguagePaper1: student.firstLanguagePaper1 || null,
        firstLanguagePaper2: student.firstLanguagePaper2 || null,
        thirdLanguage: student.thirdLanguage || null,
        additionalLanguage: student.additionalLanguage || null,
        classDetails: student.classId
      }
    });
  } catch (error) {
    console.error('Error in getStudentAcademicInfo:', error);
    res.status(500).json({ message: error.message });
  }
};

// Export ALL students as CSV (no pagination)
exports.exportStudents = async (req, res) => {
  try {
    const { classId, academicYearId, status, search, format = 'csv' } = req.query;

    const query = { isActive: true };
    if (classId) query.classId = classId;
    if (academicYearId) query.academicYearId = academicYearId;
    if (status && status !== 'all') query.status = status;
    if (search) {
      query.$or = [
        { fullName: { $regex: search, $options: 'i' } },
        { studentCode: { $regex: search, $options: 'i' } },
        { admissionNo: { $regex: search, $options: 'i' } }
      ];
    }

    const students = await Student.find(query)
      .populate('classId', 'name section displayName')
      .populate('academicYearId', 'year name')
      .sort({ 'classId.name': 1, rollNumber: 1, fullName: 1 })
      .lean();

    const headers = [
      'SL No', 'Admission No', 'Student Name', 'Class', 'Division',
      'Roll No', 'Gender', 'Date of Birth', 'Religion', 'Caste',
      'Primary Phone', 'Father Name', 'Mother Name', 'Status'
    ];

    const rows = students.map((s, i) => [
      i + 1,
      s.admissionNo || '',
      s.fullName || '',
      s.classId ? (s.classId.name || '') : '',
      s.classId ? (s.classId.section || '') : '',
      s.rollNumber || '',
      s.gender === 'M' ? 'Male' : s.gender === 'F' ? 'Female' : (s.gender || ''),
      s.dateOfBirth ? new Date(s.dateOfBirth).toLocaleDateString('en-IN') : '',
      s.religion || '',
      s.caste || '',
      s.contact?.primaryPhone || '',
      s.fatherName || '',
      s.motherName || '',
      s.status || 'active'
    ]);

    const xlsx = require('xlsx');
    const ws = xlsx.utils.aoa_to_sheet([headers, ...rows]);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, "Students");

    const excelBuffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const className = students[0]?.classId?.name || 'All';
    const filename = `Students_${className}_${Date.now()}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(excelBuffer);
  } catch (error) {
    console.error('Error in exportStudents:', error);
    res.status(500).json({ message: error.message });
  }
};

exports.bulkUpdateRollNumbers = async (req, res) => {
  try {
    const { updates } = req.body; // Expecting array of { studentId, rollNumber }
    if (!Array.isArray(updates)) {
      return res.status(400).json({ message: "Invalid updates format. Expected an array." });
    }

    const bulkOps = updates.map((update) => ({
      updateOne: {
        filter: { _id: update.studentId || update.id },
        update: { $set: { rollNumber: update.rollNumber || '' } }
      }
    }));

    if (bulkOps.length > 0) {
      await Student.bulkWrite(bulkOps);
    }

    res.json({ message: "Roll numbers updated successfully" });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.searchStudents = async (req, res) => {
  try {
    const q = req.query.q || req.query.search || '';
    if (!q || !q.trim()) {
      return res.json({ success: true, data: [] });
    }
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const trimmed = q.trim();
    const regex = new RegExp(trimmed.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&'), 'i');

    const students = await Student.find({
      isActive: true,
      $or: [
        { fullName: regex },
        { fullNameMalayalam: regex },
        { studentCode: regex },
        { admissionNo: regex },
        { rollNumber: regex },
        { phoneNumber: regex }
      ]
    })
      .populate('classId', 'name section displayName')
      .populate('academicYearId', 'name year isCurrent')
      .select('_id fullName fullNameMalayalam admissionNo studentCode rollNumber className division gender status photoUrl phoneNumber classId academicYearId')
      .sort({ className: 1, division: 1, rollNumber: 1, fullName: 1 })
      .limit(limit);

    res.json({ success: true, data: students });
  } catch (error) {
    console.error('Error in searchStudents:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getOutsourceRecords = async (req, res) => {
  try {
    let {
      academicYearId,
      standard,
      classId,
      search,
      grade,
      markMode = 'both', // 'te', 'total', 'both'
      minPercentage,
      maxPercentage,
      status = 'active',
      rollNumber,
      gender,
      page = 1,
      limit = 50,
      sortBy = 'standard', // 'rollNumber', 'admissionNo', 'name', 'standard', 'percentage'
      sortOrder = 'asc'
    } = req.query;

    // 1. Resolve academic year
    let currentYear = null;
    if (academicYearId) {
      currentYear = await AcademicYear.findById(academicYearId).lean();
    }
    if (!currentYear) {
      currentYear = await AcademicYear.findOne({ isCurrent: true }).lean();
      if (!currentYear) {
        currentYear = await AcademicYear.findOne().sort({ createdAt: -1 }).lean();
      }
    }

    const yearId = currentYear ? currentYear._id : null;

    // 2. Fetch all classes in this academic year
    const classesQuery = { isActive: true };
    if (yearId) {
      classesQuery.academicYearId = yearId;
    }
    const classes = await Class.find(classesQuery)
      .select('_id name section displayName')
      .sort({ name: 1, section: 1 })
      .lean();

    const classMap = new Map();
    classes.forEach(c => {
      if (c._id) classMap.set(c._id.toString(), c);
    });

    const distinctStandards = [...new Set(classes.map(c => c.name).filter(Boolean))].sort((a, b) => {
      const numA = parseInt(a, 10);
      const numB = parseInt(b, 10);
      if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
      return a.localeCompare(b);
    });

    // 3. Fetch all exams in this academic year (with classDetails and classIds)
    const examsQuery = { isActive: true };
    if (yearId) {
      examsQuery.academicYearId = yearId;
    }
    const allExams = await Exam.find(examsQuery)
      .select('_id name examType term startDate classDetails classIds')
      .sort({ startDate: 1, createdAt: 1 })
      .lean();

    // Map all exams to attach their target standards & clean human-readable names
    const mappedExams = allExams.map(e => {
      const stdSet = new Set((e.classDetails || []).map(c => c.className).filter(Boolean));
      if (stdSet.size === 0 && e.classIds && e.classIds.length > 0) {
        e.classIds.forEach(cId => {
          const cls = classMap.get(cId.toString());
          if (cls && cls.name) stdSet.add(cls.name);
        });
      }
      const examStandards = Array.from(stdSet).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      const stdText = examStandards.length > 0 ? ` (Std ${examStandards.join(', ')})` : '';

      let cleanName = (e.name || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      const lower = cleanName.toLowerCase();
      if (lower.includes('first mid term')) cleanName = 'First Mid Term Exam';
      else if (lower.includes('first term')) cleanName = 'First Term Exam';
      else if (lower.includes('second mid term')) cleanName = 'Second Mid Term Exam';
      else if (lower.includes('second term')) cleanName = 'Second Term Exam';
      else if (lower.includes('unit test 2') || lower.includes('unit_test_2')) cleanName = 'Unit Test 2';
      else if (lower.includes('unit test 1') || lower.includes('unit_test_1')) cleanName = 'Unit Test 1';
      else if (lower.includes('model')) cleanName = 'Model Exam';
      else if (lower.includes('annual')) cleanName = 'Annual Exam';

      return {
        _id: e._id,
        name: e.name,
        cleanName,
        displayName: `${cleanName}${stdText}`,
        examType: e.examType,
        term: e.term,
        startDate: e.startDate,
        standards: examStandards,
        standardText: examStandards.join(', ')
      };
    });

    // Filter exams by selected standard or classId
    let exams = mappedExams;
    if (standard && standard !== 'all') {
      exams = mappedExams.filter(ex => ex.standards.length === 0 || ex.standards.includes(standard));
    } else if (classId && classId !== 'all') {
      const targetClass = classMap.get(classId.toString());
      if (targetClass && targetClass.name) {
        exams = mappedExams.filter(ex => ex.standards.length === 0 || ex.standards.includes(targetClass.name));
      }
    }

    // Calculate standards summary for standard-wise dashboard
    const standardsSummary = await Promise.all(
      distinctStandards.map(async (std) => {
        const studentCount = await Student.countDocuments({ className: std, isActive: true });
        const stdClasses = classes.filter(c => c.name === std);
        const stdExams = mappedExams.filter(ex => ex.standards.length === 0 || ex.standards.includes(std));
        return {
          standard: std,
          name: `Standard ${std}`,
          studentCount,
          divisionsCount: stdClasses.length,
          divisions: stdClasses
            .map(c => c.section)
            .filter(Boolean)
            .sort((a, b) => {
              if (a.length !== b.length) return a.length - b.length;
              return a.localeCompare(b);
            }),
          exams: stdExams
        };
      })
    );

    // 4. Build student query
    const studentQuery = { isActive: true };
    if (academicYearId) {
      studentQuery.academicYearId = academicYearId;
    }
    if (status && status !== 'all') {
      studentQuery.status = status;
    }
    if (classId && classId !== 'all') {
      studentQuery.classId = classId;
    }
    if (standard && standard !== 'all') {
      studentQuery.className = standard;
    }
    if (gender && gender !== 'all') {
      studentQuery.gender = gender;
    }
    if (rollNumber && rollNumber.trim()) {
      studentQuery.rollNumber = rollNumber.trim();
    }
    if (search && search.trim()) {
      const trimmed = search.trim();
      const escaped = trimmed.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const searchRegex = { $regex: escaped, $options: 'i' };
      studentQuery.$or = [
        { fullName: searchRegex },
        { admissionNo: searchRegex },
        { rollNumber: searchRegex },
        { studentCode: searchRegex },
        { phoneNumber: searchRegex }
      ];
    }

    // 5. Query students with only needed fields (no heavy populates)
    const students = await Student.find(studentQuery)
      .select('admissionNo rollNumber fullName fullNameMalayalam gender dateOfBirth phoneNumber fatherName motherName guardianName bloodGroup category casteName religion houseName postOffice pincode status classId className division')
      .lean();

    if (students.length === 0) {
      return res.json({
        success: true,
        data: [],
        total: 0,
        page: 1,
        limit: limit === 'all' ? 0 : Number(limit),
        pages: 0,
        metadata: {
          exams,
          allExams: mappedExams,
          standards: distinctStandards,
          classes,
          academicYear: currentYear,
          standardsSummary
        }
      });
    }

    // Helper: Sort students array by non-mark fields
    const sortStudentsList = (list) => {
      list.sort((a, b) => {
        let comparison = 0;
        if (sortBy === 'rollNumber') {
          const rollA = parseInt(a.rollNumber, 10);
          const rollB = parseInt(b.rollNumber, 10);
          if (!isNaN(rollA) && !isNaN(rollB)) {
            comparison = rollA - rollB;
          } else {
            comparison = (a.rollNumber || '').localeCompare(b.rollNumber || '');
          }
        } else if (sortBy === 'admissionNo') {
          const admA = parseInt(a.admissionNo, 10);
          const admB = parseInt(b.admissionNo, 10);
          if (!isNaN(admA) && !isNaN(admB)) {
            comparison = admA - admB;
          } else {
            comparison = (a.admissionNo || '').localeCompare(b.admissionNo || '');
          }
        } else if (sortBy === 'name') {
          comparison = (a.fullName || '').localeCompare(b.fullName || '');
        } else {
          // Default: Sort by standard -> division -> rollNumber -> name
          const stdA = parseInt(a.className, 10);
          const stdB = parseInt(b.className, 10);
          if (!isNaN(stdA) && !isNaN(stdB) && stdA !== stdB) {
            comparison = stdA - stdB;
          } else if (a.className !== b.className) {
            comparison = (a.className || '').localeCompare(b.className || '');
          } else if (a.division !== b.division) {
            comparison = (a.division || '').localeCompare(b.division || '');
          } else {
            const rollA = parseInt(a.rollNumber, 10);
            const rollB = parseInt(b.rollNumber, 10);
            if (!isNaN(rollA) && !isNaN(rollB)) {
              comparison = rollA - rollB;
            } else {
              comparison = (a.fullName || '').localeCompare(b.fullName || '');
            }
          }
        }
        return sortOrder === 'desc' ? -comparison : comparison;
      });
    };

    const needsMarkFilterOrSort = 
      (grade && grade !== 'all') || 
      (minPercentage !== undefined && minPercentage !== '') || 
      (maxPercentage !== undefined && maxPercentage !== '') || 
      (sortBy === 'percentage');

    const isAll = limit === 'all' || parseInt(limit, 10) >= 10000;
    const parsedLimit = isAll ? students.length : parseInt(limit, 10) || 50;
    const parsedPage = isAll ? 1 : parseInt(page, 10) || 1;

    let targetStudents = students;

    // Fast path: If no mark filter or mark sorting and not export-all, paginate students BEFORE querying marks
    if (!needsMarkFilterOrSort && !isAll) {
      sortStudentsList(students);
      targetStudents = students.slice((parsedPage - 1) * parsedLimit, parsedPage * parsedLimit);
    }

    // 6. Batch fetch marks for the targeted students
    const targetStudentIds = targetStudents.map(s => s._id);
    const marksQuery = {
      studentId: { $in: targetStudentIds }
    };
    if (yearId) {
      marksQuery.academicYearId = yearId;
    }
    const applicableExamIds = exams.map(e => e._id);
    if (applicableExamIds.length > 0) {
      marksQuery.examId = { $in: applicableExamIds };
    }

    const marks = await Mark.find(marksQuery)
      .select('studentId examId totalMarks totalMaxMarks percentage grade subjects.subjectName subjects.subjectCode subjects.theoryScore subjects.ceScore subjects.ceMarks subjects.practicalScore subjects.totalScore subjects.maxMarks subjects.theoryMaxMarks subjects.ceMaxMarks')
      .lean();

    // Helper: Skip non-scholastic subjects (Work Education, Art Education, Drawing) in outsource calculations
    const isExcludedOutsourceSubject = (subj) => {
      const rawName = (subj?.subjectName || '').toLowerCase();
      const rawCode = (subj?.subjectCode || '').toLowerCase();
      const name = rawName.replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
      const code = rawCode.replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();

      if (
        name.includes('work education') ||
        name.includes('work exp') ||
        name.includes('work experience') ||
        name === 'we' || name === 'wed' ||
        code === 'we' || code === 'wed'
      ) return true;

      if (
        name.includes('drawing') ||
        name.includes('art education') ||
        name.includes('art culture') ||
        name.includes('art and culture') ||
        name === 'art' || name === 'ae' || name === 'draw' ||
        code === 'draw' || code === 'ae' || code === 'art'
      ) return true;

      return false;
    };

    // Map marks by studentId -> examId
    const marksByStudent = {};
    for (const m of marks) {
      if (!m.studentId || !m.examId) continue;
      const sId = m.studentId.toString();
      const eId = m.examId.toString();
      if (!marksByStudent[sId]) marksByStudent[sId] = {};

      let teScore = 0;
      let teMax = 0;
      let ceScore = 0;
      let totalScore = m.totalMarks || 0;
      let totalMax = m.totalMaxMarks || 0;

      if (m.subjects && Array.isArray(m.subjects) && m.subjects.length > 0) {
        let computedTe = 0;
        let computedTeMax = 0;
        let computedCe = 0;
        let computedTotal = 0;
        let computedTotalMax = 0;

        for (const subj of m.subjects) {
          if (isExcludedOutsourceSubject(subj)) {
            continue;
          }

          const th = Number(subj.theoryScore) || 0;
          const ce = Number(subj.ceScore || subj.ceMarks) || 0;
          const practical = Number(subj.practicalScore) || 0;
          const tot = Number(subj.totalScore) || (th + ce + practical);
          const max = Number(subj.maxMarks) || 100;

          computedTe += th;
          const teMaxSubj = Number(subj.theoryMaxMarks) || (subj.ceMaxMarks && max > subj.ceMaxMarks ? (max - subj.ceMaxMarks) : max);
          computedTeMax += teMaxSubj;

          computedCe += ce;
          computedTotal += tot;
          computedTotalMax += max;
        }

        teScore = computedTe;
        teMax = computedTeMax > 0 ? computedTeMax : computedTotalMax;
        ceScore = computedCe;
        totalScore = computedTotal;
        totalMax = computedTotalMax;
      }

      const tePct = teMax > 0 ? (teScore / teMax) * 100 : null;
      const totPct = totalMax > 0 ? (totalScore / totalMax) * 100 : null;

      marksByStudent[sId][eId] = {
        examId: eId,
        teScore,
        teMax,
        tePercentage: tePct !== null ? Number(tePct.toFixed(1)) : null,
        teGrade: calculateGradeFromPercentage(tePct),
        ceScore,
        totalScore,
        totalMax,
        totalPercentage: totPct !== null ? Number(totPct.toFixed(1)) : null,
        totalGrade: calculateGradeFromPercentage(totPct),
        grade: calculateGradeFromPercentage(totPct)
      };
    }

    // 7. Assemble unified student records
    let records = targetStudents.map(student => {
      const sId = student._id.toString();
      const sMarks = marksByStudent[sId] || {};

      let cumTeScore = 0;
      let cumTeMax = 0;
      let cumTotalScore = 0;
      let cumTotalMax = 0;
      let examsAppeared = 0;

      const examMarksMap = {};
      for (const ex of exams) {
        const eId = ex._id.toString();
        const em = sMarks[eId];
        if (em) {
          examMarksMap[eId] = em;
          cumTeScore += em.teScore || 0;
          cumTeMax += em.teMax || 0;
          cumTotalScore += em.totalScore || 0;
          cumTotalMax += em.totalMax || 0;
          examsAppeared++;
        } else {
          examMarksMap[eId] = null;
        }
      }

      const overallTePct = cumTeMax > 0 ? Number(((cumTeScore / cumTeMax) * 100).toFixed(1)) : null;
      const overallTotalPct = cumTotalMax > 0 ? Number(((cumTotalScore / cumTotalMax) * 100).toFixed(1)) : null;
      const overallGrade = calculateGradeFromPercentage(overallTotalPct);
      const overallTeGrade = calculateGradeFromPercentage(overallTePct);

      const cls = student.classId ? classMap.get(student.classId.toString()) : null;
      const stdName = student.className || cls?.name || '-';
      const divName = student.division || cls?.section || '-';

      let dobStr = '-';
      if (student.dateOfBirth) {
        try {
          const d = new Date(student.dateOfBirth);
          dobStr = !isNaN(d.getTime()) ? d.toISOString().split('T')[0] : String(student.dateOfBirth);
        } catch (_) {
          dobStr = String(student.dateOfBirth);
        }
      }

      return {
        _id: student._id,
        studentCode: student.studentCode || '',
        admissionNo: student.admissionNo || '-',
        rollNumber: student.rollNumber || '-',
        fullName: student.fullName,
        fullNameMalayalam: student.fullNameMalayalam || '',
        gender: student.gender || '-',
        dateOfBirth: dobStr,
        className: stdName,
        division: divName,
        classDisplay: `${stdName} ${divName}`.trim(),
        phoneNumber: student.phoneNumber || '-',
        fatherName: student.fatherName || '',
        motherName: student.motherName || '',
        guardianName: student.guardianName || '',
        parentName: student.fatherName || student.motherName || student.guardianName || '-',
        bloodGroup: student.bloodGroup || '-',
        category: student.category || '-',
        casteName: student.casteName || '-',
        religion: student.religion || '-',
        houseName: student.houseName || '',
        postOffice: student.postOffice || '',
        pincode: student.pincode || '',
        address: [student.houseName, student.postOffice, student.pincode].filter(Boolean).join(', ') || '-',
        status: student.status || 'active',

        // Exam Marks map
        examMarks: examMarksMap,

        // Cumulative Totals
        cumTeScore,
        cumTeMax,
        overallTePercentage: overallTePct,
        overallTeGrade,

        cumTotalScore,
        cumTotalMax,
        overallTotalPercentage: overallTotalPct,
        overallGrade,
        examsAppeared
      };
    });

    // 8. If mark filters or mark sorting were requested, filter & sort now
    if (needsMarkFilterOrSort) {
      if (grade && grade !== 'all') {
        records = records.filter(r => {
          if (markMode === 'te') {
            return r.overallTeGrade === grade;
          }
          return r.overallGrade === grade;
        });
      }

      if (minPercentage !== undefined && minPercentage !== '') {
        const min = Number(minPercentage);
        if (!isNaN(min)) {
          records = records.filter(r => {
            const val = markMode === 'te' ? r.overallTePercentage : r.overallTotalPercentage;
            return val !== null && val >= min;
          });
        }
      }

      if (maxPercentage !== undefined && maxPercentage !== '') {
        const max = Number(maxPercentage);
        if (!isNaN(max)) {
          records = records.filter(r => {
            const val = markMode === 'te' ? r.overallTePercentage : r.overallTotalPercentage;
            return val !== null && val <= max;
          });
        }
      }

      if (sortBy === 'percentage') {
        records.sort((a, b) => {
          const pctA = markMode === 'te' ? (a.overallTePercentage || 0) : (a.overallTotalPercentage || 0);
          const pctB = markMode === 'te' ? (b.overallTePercentage || 0) : (b.overallTotalPercentage || 0);
          const comp = pctB - pctA;
          return sortOrder === 'asc' ? -comp : comp;
        });
      } else {
        sortStudentsList(records);
      }

      const totalFiltered = records.length;
      const paginatedRecords = isAll
        ? records
        : records.slice((parsedPage - 1) * parsedLimit, parsedPage * parsedLimit);

      return res.json({
        success: true,
        data: paginatedRecords,
        total: totalFiltered,
        page: parsedPage,
        limit: isAll ? totalFiltered : parsedLimit,
        pages: isAll ? 1 : Math.ceil(totalFiltered / parsedLimit),
        metadata: {
          exams,
          allExams: mappedExams,
          standards: distinctStandards,
          classes,
          academicYear: currentYear,
          standardsSummary
        }
      });
    }

    // Standard fast response
    const total = students.length;
    res.json({
      success: true,
      data: records,
      total,
      page: parsedPage,
      limit: isAll ? total : parsedLimit,
      pages: isAll ? 1 : Math.ceil(total / parsedLimit),
      metadata: {
        exams,
        allExams: mappedExams,
        standards: distinctStandards,
        classes,
        academicYear: currentYear,
        standardsSummary
      }
    });
  } catch (error) {
    console.error('Error in getOutsourceRecords:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};