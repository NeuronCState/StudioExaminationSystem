const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { openQuestionBank } = require("./question-bank");

const PORT = Number(process.env.PORT || 3000);
const QUESTION_BANK_DIR = path.resolve(
  process.env.EXAM_QUESTION_BANK_DIR || path.join(__dirname, "data"),
);
const PUBLIC_DIR = path.join(__dirname, "public");
const PING_TIMEOUT_MS = 20000;
const BODY_LIMIT = 1024 * 1024;
const WS_PAYLOAD_LIMIT = 15 * 1024 * 1024;
const UPLOAD_FILE_LIMIT = 10 * 1024 * 1024;
const TOTAL_UPLOAD_LIMIT = 512 * 1024 * 1024;
const PAPER_THREE_SCORE = 80;
const MAX_STUDENTS = 200;
const ADMIN_PASSWORD = String(
  process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString("base64url"),
);
const GENERATED_ADMIN_PASSWORD = !process.env.ADMIN_PASSWORD;
const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const ADMIN_BROADCAST_DELAY_MS = 100;

const questionBank = openQuestionBank({
  dataDir: QUESTION_BANK_DIR,
});
let publicQuestionBankJson = "";
let activeQuestionIds = new Set();
let questionSummary = {};
refreshPublicQuestionBank();

const students = new Map();
const adminClients = new Set();
const adminTokens = new Map();
const loginAttempts = new Map();
const socketServer = new WebSocketServer({
  noServer: true,
  maxPayload: WS_PAYLOAD_LIMIT,
});
const examState = {
  started: false,
  startedAt: null,
  sessionId: crypto.randomUUID(),
  questionBankRevision: null,
};
let adminBroadcastTimer = null;
let totalUploadBytes = 0;
let questionBankClosed = false;

const server = http.createServer(async (req, res) => {
  try {
    setSecurityHeaders(res);
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/") {
      return sendFile(res, path.join(PUBLIC_DIR, "student.html"));
    }

    if (req.method === "GET" && url.pathname === "/admin") {
      return sendFile(res, path.join(PUBLIC_DIR, "admin.html"));
    }

    if (req.method === "GET" && url.pathname === "/admin/questions") {
      return sendFile(res, path.join(PUBLIC_DIR, "questions.html"));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/students") {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, getAdminSnapshot());
    }

    if (req.method === "GET" && url.pathname === "/api/admin/results.csv") {
      if (!requireAdmin(req, res)) return;
      return handleExportResults(res);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/auth") {
      const body = await readJsonBody(req);
      if (!allowAdminLogin(req))
        return sendJson(res, { error: "尝试次数过多，请稍后再试" }, 429);
      if (!safeEqual(String(body.password || ""), ADMIN_PASSWORD)) {
        recordFailedLogin(req);
        return sendJson(res, { error: "密码错误" }, 401);
      }
      clearFailedLogins(req);
      const token = crypto.randomBytes(32).toString("hex");
      adminTokens.set(token, Date.now() + ADMIN_TOKEN_TTL_MS);
      return sendJson(res, { token, expiresIn: ADMIN_TOKEN_TTL_MS });
    }

    if (req.method === "GET" && url.pathname === "/api/exam/state") {
      return sendJson(res, { exam: examState });
    }

    if (req.method === "GET" && url.pathname === "/api/question-bank") {
      return sendJsonText(res, publicQuestionBankJson);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/question-bank") {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, { bank: questionBank.getAdminBank() });
    }
    if (req.method === "POST" && url.pathname === "/api/admin/questions") {
      if (!requireAdmin(req, res)) return;
      if (examState.started)
        return sendJson(
          res,
          {
            error: { code: "EXAM_STARTED", message: "考试开始后不能修改题库" },
          },
          409,
        );
      return await handleQuestionCreate(req, res);
    }
    if (
      req.method === "PATCH" &&
      url.pathname.startsWith("/api/admin/questions/")
    ) {
      if (!requireAdmin(req, res)) return;
      if (examState.started)
        return sendJson(
          res,
          {
            error: { code: "EXAM_STARTED", message: "考试开始后不能修改题库" },
          },
          409,
        );
      return await handleQuestionUpdate(
        req,
        res,
        decodePathSegment(url.pathname.slice("/api/admin/questions/".length)),
      );
    }

    if (
      req.method === "GET" &&
      url.pathname.startsWith("/api/admin/student/")
    ) {
      if (!requireAdmin(req, res)) return;
      const studentPath = url.pathname.replace("/api/admin/student/", "");
      const fileMatch = studentPath.match(/^([^/]+)\/file\/([^/]+)$/);
      if (fileMatch)
        return handleAdminStudentFile(
          res,
          decodePathSegment(fileMatch[1]),
          decodePathSegment(fileMatch[2]),
        );
      const id = decodePathSegment(studentPath);
      return handleAdminStudent(res, id);
    }

    if (
      req.method === "POST" &&
      url.pathname.startsWith("/api/admin/student/") &&
      url.pathname.endsWith("/review")
    ) {
      if (!requireAdmin(req, res)) return;
      const id = decodePathSegment(
        url.pathname
          .replace("/api/admin/student/", "")
          .replace(/\/review$/, ""),
      );
      return await handleAdminReview(req, res, id);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/exam/start") {
      if (!requireAdmin(req, res)) return;
      return handleStartExam(res);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/exam/reset") {
      if (!requireAdmin(req, res)) return;
      return handleResetExam(res);
    }

    if (req.method === "POST" && url.pathname === "/api/student/register") {
      return await handleRegister(req, res);
    }

    if (req.method === "GET" && !url.pathname.includes("..")) {
      const staticPath = path.resolve(PUBLIC_DIR, `.${url.pathname}`);
      if (
        staticPath === PUBLIC_DIR ||
        staticPath.startsWith(`${PUBLIC_DIR}${path.sep}`)
      ) {
        return sendFile(res, staticPath);
      }
    }

    sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      const status = Number(error.statusCode || 500);
      sendJson(
        res,
        { error: status >= 500 ? "Server error" : error.message },
        status,
      );
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  const actualPort = server.address().port;
  console.log(`Exam system running at http://0.0.0.0:${actualPort}`);
  console.log("Local admin:", `http://127.0.0.1:${actualPort}/admin`);
  if (GENERATED_ADMIN_PASSWORD) console.log("Admin password:", ADMIN_PASSWORD);
  console.log("LAN addresses:");
  for (const address of getLanAddresses()) {
    console.log(`  http://${address}:${actualPort}`);
  }
});

server.on("upgrade", (req, socket, head) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname !== "/ws/student" && url.pathname !== "/ws/admin") {
      socket.destroy();
      return;
    }
    const adminToken = url.searchParams.get("token");
    if (url.pathname === "/ws/admin" && !isAdminTokenValid(adminToken)) {
      socket.destroy();
      return;
    }
    socketServer.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname === "/ws/admin") handleAdminSocket(ws, adminToken);
      else handleStudentSocket(ws, url);
    });
  } catch {
    socket.destroy();
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; clearing single-session exam data.`);
  clearTimeout(adminBroadcastTimer);
  for (const client of socketServer.clients) client.terminate();
  server.close(() => {
    students.clear();
    adminTokens.clear();
    closeQuestionBank();
    process.exit(0);
  });
  setTimeout(() => {
    students.clear();
    adminTokens.clear();
    closeQuestionBank();
    process.exit(1);
  }, 3000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

function requireAdmin(req, res) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (isAdminTokenValid(token)) return true;
  sendJson(res, { error: "需要监考端密码" }, 401);
  return false;
}

const disconnectTimer = setInterval(() => {
  const now = Date.now();
  for (const student of students.values()) {
    if (student.online && now - student.lastPingAt > PING_TIMEOUT_MS) {
      if (student.status === "submitted")
        markOfflineAfterSubmission(student, "ping-timeout");
      else markDisconnected(student, "ping-timeout");
    }
  }
}, 3000);
disconnectTimer.unref();

async function handleRegister(req, res) {
  const body = await readJsonBody(req);
  const nickname = cleanText(body.nickname, 40);
  const contact = cleanText(body.contact, 64);
  const major = cleanText(body.major, 80);

  if (!nickname || !contact) {
    return sendJson(res, { error: "昵称和联系方式必填" }, 400);
  }

  const existing = findExistingStudent(nickname, contact);
  if (existing) {
    if (!verifyStudentToken(existing, body.studentToken)) {
      return sendJson(
        res,
        { error: "该考生已登记，请返回原考试页面继续" },
        409,
      );
    }
    logConnection(existing, "revisited");
    scheduleAdminBroadcast();
    return sendJson(res, {
      studentId: existing.id,
      studentToken: body.studentToken,
      student: publicStudent(existing),
      exam: examState,
    });
  }

  if (students.size >= MAX_STUDENTS) {
    return sendJson(res, { error: "本场考试登记人数已达上限" }, 503);
  }

  const studentToken = crypto.randomBytes(32).toString("hex");
  const student = createStudent({
    nickname,
    contact,
    major,
    tokenHash: hashToken(studentToken),
  });
  scheduleAdminBroadcast();
  sendJson(
    res,
    {
      studentId: student.id,
      studentToken,
      student: publicStudent(student),
      exam: examState,
    },
    201,
  );
}

function handleStudentSocket(ws, url) {
  const studentId = String(url.searchParams.get("studentId") || "");
  const student = students.get(studentId);
  if (!student || !verifyStudentToken(student, url.searchParams.get("token"))) {
    return ws.close(1008, "Invalid student credentials");
  }

  student.studentClients.add(ws);
  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  logConnection(
    student,
    wasOffline && student.hasConnected ? "reconnected" : "connected",
  );
  student.hasConnected = true;
  ws.send(
    JSON.stringify({
      type: "connected",
      student: publicStudent(student),
      exam: examState,
    }),
  );
  ws.send(JSON.stringify({ type: "exam_state", exam: examState }));
  scheduleAdminBroadcast();

  ws.on("message", async (raw) => {
    try {
      if (!allowStudentMessage(student)) {
        ws.close(1008, "Message rate limit exceeded");
        return;
      }
      const message = JSON.parse(raw.toString());
      if (message.type === "ping") {
        touchStudent(student);
        ws.send(JSON.stringify({ type: "pong", at: student.lastSeenAt }));
      } else if (message.type === "save") {
        const savedAt = saveStudentAnswers(
          student,
          message.answers,
          message.openQuestion,
        );
        ws.send(JSON.stringify({ type: "saved", savedAt }));
        scheduleAdminBroadcast();
      } else if (message.type === "submit") {
        const submittedAt = submitStudent(
          student,
          message.answers,
          message.openQuestion,
          message.files || [],
        );
        ws.send(JSON.stringify({ type: "submitted", submittedAt }));
        scheduleAdminBroadcast();
      } else if (message.type === "proctor_event") {
        recordProctorEvent(student, message.event);
        scheduleAdminBroadcast();
      } else {
        throw httpError(400, "Unknown message type");
      }
    } catch (error) {
      ws.send(JSON.stringify({ type: "error", message: error.message }));
    }
  });

  ws.on("close", () => {
    student.studentClients.delete(ws);
    if (!student.resetting && student.studentClients.size === 0) {
      if (student.status === "submitted")
        markOfflineAfterSubmission(student, "websocket-close");
      else markDisconnected(student, "websocket-close");
    }
  });
  ws.on("error", () => ws.close());
}

async function handleQuestionUpdate(req, res, questionId) {
  const body = await readJsonBody(req);
  try {
    const question = questionBank.updateQuestion(questionId, body);
    if (!question)
      return sendJson(
        res,
        { error: { code: "NOT_FOUND", message: "题目不存在" } },
        404,
      );
    refreshPublicQuestionBank();
    sendJson(res, { data: question });
  } catch (error) {
    const status =
      error.code === "REVISION_CONFLICT" || error.code === "CONFLICT"
        ? 409
        : error.code === "VALIDATION_ERROR"
          ? 422
          : 500;
    sendJson(
      res,
      { error: { code: error.code || "SERVER_ERROR", message: error.message } },
      status,
    );
  }
}

async function handleQuestionCreate(req, res) {
  const body = await readJsonBody(req);
  try {
    const question = questionBank.createQuestion(body);
    refreshPublicQuestionBank();
    res.setHeader(
      "Location",
      `/api/admin/questions/${encodeURIComponent(question.id)}`,
    );
    sendJson(res, { data: question }, 201);
  } catch (error) {
    const status =
      error.code === "CONFLICT"
        ? 409
        : error.code === "VALIDATION_ERROR"
          ? 422
          : 500;
    sendJson(
      res,
      { error: { code: error.code || "SERVER_ERROR", message: error.message } },
      status,
    );
  }
}

function touchStudent(student) {
  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  if (wasOffline) {
    logConnection(student, "reconnected");
    scheduleAdminBroadcast();
  }
}

function saveStudentAnswers(student, answers, openQuestion) {
  assertExamWritable(student);
  student.answers = normalizeAnswers(answers);
  student.scoreBreakdown = questionBank.calculateScoreBreakdown(
    student.answers,
  );
  student.currentScore = student.scoreBreakdown.objectiveScore;
  student.openQuestion = normalizeOpenQuestion(openQuestion);
  student.lastSavedAt = nowIso();
  touchStudent(student);
  return student.lastSavedAt;
}

function submitStudent(student, answers, openQuestion, files) {
  assertExamWritable(student);
  const normalizedAnswers = normalizeAnswers(answers);
  const normalizedOpenQuestion = normalizeOpenQuestion(openQuestion);
  const preparedFiles = prepareUploadedFiles(files);
  const uploadBytes = preparedFiles.reduce(
    (total, file) => total + file.buffer.length,
    0,
  );
  if (totalUploadBytes + uploadBytes > TOTAL_UPLOAD_LIMIT)
    throw httpError(507, "本场考试的 HTML 文件总量已达安全上限");

  student.answers = normalizedAnswers;
  student.scoreBreakdown = questionBank.calculateScoreBreakdown(
    student.answers,
  );
  student.currentScore = student.scoreBreakdown.objectiveScore;
  student.openQuestion = normalizedOpenQuestion;
  student.status = "submitted";
  student.submittedAt = nowIso();
  touchStudent(student);
  const uploadedFiles = saveUploadedFiles(student, preparedFiles);
  student.uploadedFiles = uploadedFiles;
  totalUploadBytes += uploadBytes;
  return student.submittedAt;
}

function handleStartExam(res) {
  if (questionSummary.total < 1)
    return sendJson(res, { error: "题库没有可用题目，不能开始考试" }, 409);
  if (!examState.started) {
    examState.started = true;
    examState.startedAt = nowIso();
    examState.questionBankRevision = questionSummary.revision;
  }

  for (const student of students.values()) {
    if (student.status === "waiting") {
      student.status = "in_progress";
    }
  }

  broadcastExamState();
  broadcastAdmin();
  sendJson(res, { ok: true, exam: examState });
}

function handleResetExam(res) {
  examState.sessionId = crypto.randomUUID();
  examState.started = false;
  examState.startedAt = null;
  examState.questionBankRevision = null;
  for (const student of students.values()) {
    student.resetting = true;
    for (const client of student.studentClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: "reset", exam: examState }));
        client.close(1000, "Exam reset");
      }
    }
  }
  students.clear();
  totalUploadBytes = 0;
  broadcastExamState();
  broadcastAdmin();
  sendJson(res, { ok: true, exam: examState });
}

function handleAdminSocket(ws, token) {
  adminClients.add(ws);
  ws.send(JSON.stringify({ type: "snapshot", ...getAdminSnapshot() }));
  const expiresAt = adminTokens.get(String(token || "")) || Date.now();
  const expiryTimer = setTimeout(
    () => ws.close(4001, "Admin session expired"),
    Math.max(1, expiresAt - Date.now()),
  );
  expiryTimer.unref();
  const cleanup = () => {
    clearTimeout(expiryTimer);
    adminClients.delete(ws);
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}

function handleAdminStudent(res, id) {
  const student = students.get(id);
  if (!student) return sendJson(res, { error: "Not found" }, 404);
  sendJson(res, {
    student: publicStudent(student),
    answers: student.answers,
    openQuestion: student.openQuestion,
    logs: student.logs,
    uploadedFiles: student.uploadedFiles || [],
    review: student.review || null,
  });
}

function handleExportResults(res) {
  const headers = [
    "姓名",
    "联系电话",
    "专业",
    "状态",
    "在线状态",
    "第一卷原始得分",
    "第一卷基础分",
    "第一卷附加分",
    "第二卷分数",
    "基础总分（满分200）",
    "第三卷分数",
    "含附加总分",
    "已答题数",
    "登记时间",
    "提交时间",
    "断线次数",
  ];
  const rows = [...students.values()]
    .sort((a, b) => a.nickname.localeCompare(b.nickname, "zh-CN"))
    .map((student) => {
      const item = publicStudent(student);
      return [
        item.nickname,
        item.contact,
        item.major,
        statusLabel(item.status),
        item.online ? "在线" : "离线",
        item.paperOneRawScore,
        item.paperOneBaseScore,
        item.paperOneBonusScore,
        item.paperTwoScore,
        item.baseScore,
        item.paperThreeScore,
        item.currentScore,
        item.answerCount,
        item.startedAt,
        item.submittedAt || "",
        item.disconnectCount,
      ];
    });
  const csv = `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
  const filename = `exam-results-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
  });
  res.end(csv);
}

function handleAdminStudentFile(res, id, savedName) {
  const student = students.get(id);
  if (
    !student ||
    !student.uploadedFiles?.some((file) => file.savedName === savedName)
  ) {
    return sendJson(res, { error: "File not found" }, 404);
  }
  const buffer = student.uploadedFileBuffers.get(savedName);
  if (!buffer) return sendJson(res, { error: "File not found" }, 404);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader(
    "Content-Security-Policy",
    "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Length", buffer.length);
  res.end(buffer);
}

async function handleAdminReview(req, res, id) {
  const student = students.get(id);
  if (!student) return sendJson(res, { error: "Not found" }, 404);
  if (student.status !== "submitted")
    return sendJson(res, { error: "考生尚未提交答卷" }, 409);
  const body = await readJsonBody(req);
  const score = Number(body.score);
  if (!Number.isInteger(score) || score < 0 || score > PAPER_THREE_SCORE) {
    return sendJson(res, { error: "第三卷分数必须是 0 到 80 之间的整数" }, 422);
  }
  student.review = {
    score,
    reviewedAt: nowIso(),
  };
  broadcastAdmin();
  sendJson(res, { ok: true, review: student.review });
}

function createStudent({ nickname, contact, major, tokenHash }) {
  const id = crypto.randomUUID();

  const student = {
    id,
    nickname,
    contact,
    major,
    tokenHash,
    online: false,
    hasConnected: false,
    hasDisconnected: false,
    disconnectCount: 0,
    lastDisconnectAt: null,
    lastSeenAt: null,
    lastPingAt: 0,
    startedAt: nowIso(),
    lastSavedAt: null,
    submittedAt: null,
    status: examState.started ? "in_progress" : "waiting",
    answers: {},
    currentScore: 0,
    scoreBreakdown: emptyScoreBreakdown(),
    openQuestion: {},
    logs: [],
    uploadedFiles: [],
    uploadedFileBuffers: new Map(),
    messageWindowStartedAt: Date.now(),
    messageCount: 0,
    proctorEvents: [],
    proctorEventCounts: Object.create(null),
    lastProctorEventAt: Object.create(null),
    studentClients: new Set(),
  };

  students.set(id, student);
  logConnection(student, "registered");
  return student;
}

function findExistingStudent(nickname, contact) {
  for (const student of students.values()) {
    if (student.nickname === nickname && student.contact === contact) {
      return student;
    }
  }
  return null;
}

function markDisconnected(student, reason) {
  if (!student.online) return;
  student.online = false;
  student.hasDisconnected = true;
  student.disconnectCount += 1;
  student.lastDisconnectAt = nowIso();
  logConnection(student, "disconnected", { reason });
  scheduleAdminBroadcast();
}

function markOfflineAfterSubmission(student, reason) {
  if (!student.online) return;
  student.online = false;
  student.lastSeenAt = nowIso();
  logConnection(student, "left_after_submission", { reason });
  scheduleAdminBroadcast();
}

function logConnection(student, type, extra = {}) {
  student.logs.push({ type, time: nowIso(), ...extra });
}

function recordProctorEvent(student, rawEvent) {
  const event = String(rawEvent || "");
  const allowed = new Set([
    "copy_blocked",
    "screen_capture_key",
    "page_hidden",
    "window_blurred",
  ]);
  if (!allowed.has(event)) throw httpError(400, "Unknown proctor event");

  // Ignore duplicate browser signals for the same action while retaining every
  // distinct attempt in the invigilator timeline.
  const now = Date.now();
  if (now - Number(student.lastProctorEventAt[event] || 0) < 750) return;
  student.lastProctorEventAt[event] = now;
  student.proctorEventCounts[event] =
    Number(student.proctorEventCounts[event] || 0) + 1;
  student.proctorEvents.push({ type: event, time: nowIso() });
  if (student.proctorEvents.length > 100) student.proctorEvents.shift();
  logConnection(student, event);
  if (student.logs.length > 200) student.logs.shift();
  touchStudent(student);
}

function prepareUploadedFiles(files) {
  if (!Array.isArray(files)) throw httpError(422, "上传文件格式错误");
  if (files.length > 1) throw httpError(422, "只允许提交一个 HTML 文件");
  return files.map((file) => {
    if (!file || typeof file !== "object" || !file.name || !file.data)
      throw httpError(422, "上传文件不完整");
    const safeName = sanitizeFilename(file.name);
    if (!/\.html?$/i.test(safeName))
      throw httpError(422, "只允许提交 HTML 文件");
    const data = String(file.data).replace(/\s/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0)
      throw httpError(422, "HTML 文件编码无效");
    if (Math.floor((data.length * 3) / 4) > UPLOAD_FILE_LIMIT)
      throw httpError(413, "HTML 文件不能超过 10 MB");
    const buffer = Buffer.from(data, "base64");
    if (buffer.length > UPLOAD_FILE_LIMIT)
      throw httpError(413, "HTML 文件不能超过 10 MB");
    return {
      originalName: cleanText(file.name, 120),
      safeName,
      type: "text/html",
      buffer,
    };
  });
}

function saveUploadedFiles(student, files) {
  const saved = [];

  for (const file of files) {
    const savedName = `${crypto.randomUUID()}_${file.safeName}`;
    student.uploadedFileBuffers.set(savedName, file.buffer);
    saved.push({
      originalName: file.originalName,
      savedName,
      size: file.buffer.length,
      type: file.type,
    });
  }

  return saved;
}

function publicStudent(student) {
  const answerIds = Object.keys(student.answers || {}).filter((id) =>
    String(student.answers[id] || "").trim(),
  );
  const answerCount = answerIds.length;
  return {
    id: student.id,
    nickname: student.nickname,
    contact: student.contact,
    major: student.major,
    online: student.online,
    hasDisconnected: student.hasDisconnected,
    disconnectCount: student.disconnectCount,
    proctorEventCount: student.proctorEvents?.length || 0,
    proctorEventCounts: student.proctorEventCounts || {},
    lastDisconnectAt: student.lastDisconnectAt,
    lastSeenAt: student.lastSeenAt,
    startedAt: student.startedAt,
    lastSavedAt: student.lastSavedAt,
    submittedAt: student.submittedAt,
    status: student.status,
    answerCount,
    currentScore: totalScore(student),
    objectiveScore: student.currentScore,
    paperOneRawScore: student.scoreBreakdown?.paperOneRawScore || 0,
    paperOneBaseScore: student.scoreBreakdown?.paperOneBaseScore || 0,
    paperOneBonusScore: student.scoreBreakdown?.paperOneBonusScore || 0,
    paperTwoScore: student.scoreBreakdown?.paperTwoScore || 0,
    objectiveBaseScore: student.scoreBreakdown?.objectiveBaseScore || 0,
    baseScore:
      Number(student.scoreBreakdown?.objectiveBaseScore || 0) +
      reviewScore(student),
    paperThreeScore: reviewScore(student),
    answerCounts: {
      paperOneHardware: answerIds.filter((id) => id.startsWith("hardware-"))
        .length,
      paperOneSoftware: answerIds.filter((id) => id.startsWith("software-"))
        .length,
      paperOneAi: answerIds.filter((id) => id.startsWith("ai-")).length,
      paperOneC: answerIds.filter((id) => id.startsWith("c-")).length,
      paperOne: answerIds.filter((id) => /^(hardware|software|ai|c)-/.test(id))
        .length,
      paperTwo: answerIds.filter((id) => id.startsWith("p2-")).length,
      paperThree: answerIds.filter((id) => id.startsWith("p3-")).length,
    },
    phase: student.openQuestion?.phase || 1,
    activeModule: student.openQuestion?.activeModule || null,
    questionIndex: student.openQuestion?.questionIndex ?? null,
    uploadedFiles: student.uploadedFiles || [],
    reviewScore: reviewScore(student),
    reviewedAt: student.review?.reviewedAt || null,
  };
}

function totalScore(student) {
  return Number(student.currentScore || 0) + reviewScore(student);
}

function reviewScore(student) {
  const score = Number(student.review?.score);
  return Number.isInteger(score) && score >= 0 && score <= PAPER_THREE_SCORE
    ? score
    : 0;
}

function emptyScoreBreakdown() {
  return {
    paperOneRawScore: 0,
    paperOneBaseScore: 0,
    paperOneBonusScore: 0,
    paperTwoScore: 0,
    objectiveBaseScore: 0,
    objectiveScore: 0,
  };
}

function getAdminSnapshot() {
  return {
    generatedAt: nowIso(),
    exam: examState,
    questionSummary,
    students: [...students.values()].map(publicStudent),
  };
}

function broadcastAdmin() {
  if (adminBroadcastTimer) {
    clearTimeout(adminBroadcastTimer);
    adminBroadcastTimer = null;
  }
  const snapshot = getAdminSnapshot();
  for (const client of adminClients) {
    if (client.readyState === WebSocket.OPEN)
      client.send(JSON.stringify({ type: "snapshot", ...snapshot }));
  }
}

function scheduleAdminBroadcast() {
  if (adminBroadcastTimer) return;
  adminBroadcastTimer = setTimeout(broadcastAdmin, ADMIN_BROADCAST_DELAY_MS);
}

function broadcastExamState() {
  const data = { exam: examState };
  for (const student of students.values()) {
    for (const client of student.studentClients) {
      if (client.readyState === WebSocket.OPEN)
        client.send(JSON.stringify({ type: "exam_state", ...data }));
    }
  }
}

function assertExamWritable(student) {
  if (!examState.started || student.status === "waiting")
    throw httpError(409, "考试尚未开始");
  if (student.status === "submitted")
    throw httpError(409, "答卷已经提交，不能继续修改");
  if (student.status !== "in_progress")
    throw httpError(409, "当前考生状态不能保存答卷");
}

function normalizeAnswers(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw httpError(422, "答卷格式错误");
  const entries = Object.entries(value);
  if (entries.length > 200) throw httpError(422, "答卷题目数量异常");
  const answers = Object.create(null);
  for (const [rawKey, rawValue] of entries) {
    const key = String(rawKey);
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(key) ||
      key === "__proto__" ||
      key === "constructor" ||
      !activeQuestionIds.has(key)
    ) {
      throw httpError(422, "答卷包含无效题目标识");
    }
    const answer = String(rawValue ?? "");
    if (answer.length > 100000) throw httpError(422, "单题答案内容过长");
    answers[key] = answer;
  }
  return answers;
}

function normalizeOpenQuestion(value) {
  const source =
    value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const phase = Math.min(
    3,
    Math.max(1, Number.parseInt(source.phase, 10) || 1),
  );
  const activeModule = ["hardware", "software", "ai", "c"].includes(
    source.activeModule,
  )
    ? source.activeModule
    : null;
  const questionIndex = Math.min(
    200,
    Math.max(0, Number.parseInt(source.questionIndex, 10) || 0),
  );
  return { phase, activeModule, questionIndex };
}

function hashToken(token) {
  return crypto
    .createHash("sha256")
    .update(String(token || ""))
    .digest("hex");
}

function verifyStudentToken(student, token) {
  if (!student?.tokenHash || !token) return false;
  return safeEqual(hashToken(token), student.tokenHash);
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function allowStudentMessage(student) {
  const now = Date.now();
  if (now - student.messageWindowStartedAt >= 10000) {
    student.messageWindowStartedAt = now;
    student.messageCount = 0;
  }
  student.messageCount += 1;
  return student.messageCount <= 60;
}

function isAdminTokenValid(token) {
  const expiresAt = adminTokens.get(String(token || ""));
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    adminTokens.delete(String(token));
    return false;
  }
  return true;
}

function requestIp(req) {
  return String(req.socket.remoteAddress || "unknown");
}

function allowAdminLogin(req) {
  const now = Date.now();
  const attempts = (loginAttempts.get(requestIp(req)) || []).filter(
    (time) => now - time < 60000,
  );
  loginAttempts.set(requestIp(req), attempts);
  return attempts.length < 5;
}

function recordFailedLogin(req) {
  const ip = requestIp(req);
  loginAttempts.set(
    ip,
    [...(loginAttempts.get(ip) || []), Date.now()].slice(-5),
  );
}

function clearFailedLogins(req) {
  loginAttempts.delete(requestIp(req));
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function cleanText(value, maxLength) {
  return String(value ?? "")
    .trim()
    .slice(0, maxLength);
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, "JSON 格式错误");
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(httpError(413, "请求内容过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function sendJsonText(res, json, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
  });
  res.end(json);
}

function refreshPublicQuestionBank() {
  const bank = questionBank.getPublicBank();
  const groups = {
    paperOneHardware: bank.paper1.hardware || [],
    paperOneSoftware: bank.paper1.software || [],
    paperOneAi: bank.paper1.ai || [],
    paperOneC: bank.paper1.c || [],
    paperTwo: bank.paper2 || [],
    paperThree: bank.paper3 || [],
  };
  activeQuestionIds = new Set(
    Object.values(groups).flatMap((questions) =>
      questions.map((question) => question.id),
    ),
  );
  questionSummary = {
    revision: Number(bank.revision || 1),
    total: activeQuestionIds.size,
    counts: Object.fromEntries(
      Object.entries(groups).map(([name, questions]) => [
        name,
        questions.length,
      ]),
    ),
  };
  publicQuestionBankJson = JSON.stringify({ bank });
}

function setSecurityHeaders(res) {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
}

function sendFile(res, file) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return sendJson(res, { error: "Not found" }, 404);
  }

  const ext = path.extname(file).toLowerCase();
  const contentType =
    {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".svg": "image/svg+xml",
    }[ext] || "application/octet-stream";

  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
}

function sanitizeFilename(input) {
  return String(input)
    .replace(/[\\/:*?"<>|]/g, "_")
    .slice(0, 120);
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw httpError(400, "URL 编码无效");
  }
}

function closeQuestionBank() {
  if (questionBankClosed) return;
  questionBankClosed = true;
  questionBank.close();
}

function csvCell(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function statusLabel(status) {
  return (
    { waiting: "候考中", in_progress: "答题中", submitted: "已提交" }[status] ||
    status ||
    "未知"
  );
}

function nowIso() {
  const date = new Date();
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  const local = new Date(date.getTime() + offsetMinutes * 60 * 1000)
    .toISOString()
    .replace("Z", "");
  return `${local}${offset}`;
}

function getLanAddresses() {
  const result = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const item of entries || []) {
      if (item.family === "IPv4" && !item.internal) {
        result.push(item.address);
      }
    }
  }
  return result;
}
