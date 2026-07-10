const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");
const { openQuestionBank } = require("./question-bank");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "submissions");
const QUESTION_BANK_DIR = path.join(__dirname, "data");
const PUBLIC_DIR = path.join(__dirname, "public");
const PING_TIMEOUT_MS = 15000;
const BODY_LIMIT = 30 * 1024 * 1024;
const ADMIN_PASSWORD = "arona";

ensureDir(DATA_DIR);
clearDirectory(DATA_DIR);
const questionBank = openQuestionBank({
  dataDir: QUESTION_BANK_DIR,
  studentMarkdownPath: path.join(__dirname, "..", "考题内容", "工作室入学考试-学生版.md"),
  teacherMarkdownPath: path.join(__dirname, "..", "考题内容", "工作室入学考试.md")
});

const students = new Map();
const adminClients = new Set();
const adminTokens = new Set();
const socketServer = new WebSocketServer({ noServer: true });
const examState = {
  started: false,
  startedAt: null,
  sessionId: crypto.randomUUID()
};

const server = http.createServer(async (req, res) => {
  try {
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

    if (req.method === "POST" && url.pathname === "/api/admin/auth") {
      const body = await readJsonBody(req);
      if (body.password !== ADMIN_PASSWORD) return sendJson(res, { error: "密码错误" }, 401);
      const token = crypto.randomBytes(32).toString("hex");
      adminTokens.add(token);
      return sendJson(res, { token });
    }

    if (req.method === "GET" && url.pathname === "/api/exam/state") {
      return sendJson(res, { exam: examState });
    }

    if (req.method === "GET" && url.pathname === "/api/question-bank") {
      return sendJson(res, { bank: questionBank.getPublicBank() });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/question-bank") {
      if (!requireAdmin(req, res)) return;
      return sendJson(res, { bank: questionBank.getAdminBank() });
    }
    if (req.method === "POST" && url.pathname === "/api/admin/questions") {
      if (!requireAdmin(req, res)) return;
      return handleQuestionCreate(req, res);
    }
    if (req.method === "PATCH" && url.pathname.startsWith("/api/admin/questions/")) {
      if (!requireAdmin(req, res)) return;
      return handleQuestionUpdate(req, res, decodeURIComponent(url.pathname.slice("/api/admin/questions/".length)));
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/admin/student/")) {
      if (!requireAdmin(req, res)) return;
      const studentPath = url.pathname.replace("/api/admin/student/", "");
      const fileMatch = studentPath.match(/^([^/]+)\/file\/([^/]+)$/);
      if (fileMatch) return handleAdminStudentFile(res, decodeURIComponent(fileMatch[1]), decodeURIComponent(fileMatch[2]));
      const id = decodeURIComponent(studentPath);
      return handleAdminStudent(res, id);
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/admin/student/") && url.pathname.endsWith("/review")) {
      if (!requireAdmin(req, res)) return;
      const id = decodeURIComponent(url.pathname.replace("/api/admin/student/", "").replace(/\/review$/, ""));
      return handleAdminReview(req, res, id);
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
      return handleRegister(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/student/ping") {
      return handlePing(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/student/save") {
      return handleSave(req, res);
    }

    if (req.method === "POST" && url.pathname === "/api/student/submit") {
      return handleSubmit(req, res);
    }

    if (req.method === "GET" && !url.pathname.includes("..")) {
      const staticPath = path.join(PUBLIC_DIR, url.pathname);
      if (staticPath.startsWith(PUBLIC_DIR)) {
        return sendFile(res, staticPath);
      }
    }

    sendJson(res, { error: "Not found" }, 404);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      sendJson(res, { error: "Server error" }, 500);
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Exam system running at http://0.0.0.0:${PORT}`);
  console.log("Local admin:", `http://127.0.0.1:${PORT}/admin`);
  console.log("LAN addresses:");
  for (const address of getLanAddresses()) {
    console.log(`  http://${address}:${PORT}`);
  }
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== "/ws/student" && url.pathname !== "/ws/admin") {
    socket.destroy();
    return;
  }
  if (url.pathname === "/ws/admin" && !adminTokens.has(url.searchParams.get("token"))) {
    socket.destroy();
    return;
  }
  socketServer.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === "/ws/admin") handleAdminSocket(ws);
    else handleStudentSocket(ws, url);
  });
});

function requireAdmin(req, res) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (adminTokens.has(token)) return true;
  sendJson(res, { error: "需要监考端密码" }, 401);
  return false;
}

setInterval(() => {
  let changed = false;
  const now = Date.now();
  for (const student of students.values()) {
    if (student.status !== "submitted" && student.online && now - student.lastPingAt > PING_TIMEOUT_MS) {
      markDisconnected(student, "ping-timeout");
      changed = true;
    }
  }
  if (changed) broadcastAdmin();
}, 3000);

async function handleRegister(req, res) {
  const body = await readJsonBody(req);
  const nickname = String(body.nickname || "").trim();
  const contact = String(body.contact || "").trim();
  const major = String(body.major || "").trim();

  if (!nickname || !contact) {
    return sendJson(res, { error: "昵称和联系方式必填" }, 400);
  }

  const existing = findExistingStudent(nickname, contact);
  const student = existing || createStudent({ nickname, contact, major });
  if (existing) logConnection(student, "revisited");

  writeStudentFiles(student);
  broadcastAdmin();
  sendJson(res, { studentId: student.id, student: publicStudent(student), exam: examState });
}

function handleStudentSocket(ws, url) {
  const studentId = String(url.searchParams.get("studentId") || "");
  const student = students.get(studentId);
  if (!student) return ws.close(1008, "Invalid studentId");

  student.studentClients.add(ws);
  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  logConnection(student, wasOffline && student.hasConnected ? "reconnected" : "connected");
  student.hasConnected = true;
  writeStudentFiles(student);
  ws.send(JSON.stringify({ type: "connected", student: publicStudent(student), exam: examState }));
  ws.send(JSON.stringify({ type: "exam_state", exam: examState }));
  broadcastAdmin();

  ws.on("message", async (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === "ping") {
        touchStudent(student);
        ws.send(JSON.stringify({ type: "pong", at: student.lastSeenAt }));
        broadcastAdmin();
      } else if (message.type === "save") {
        const savedAt = saveStudentAnswers(student, message.answers, message.currentScore, message.openQuestion);
        ws.send(JSON.stringify({ type: "saved", savedAt }));
        broadcastAdmin();
      } else if (message.type === "submit") {
        const submittedAt = submitStudent(student, message.answers, message.currentScore, message.openQuestion, message.files || []);
        ws.send(JSON.stringify({ type: "submitted", submittedAt }));
        broadcastAdmin();
      }
    } catch (error) {
      ws.send(JSON.stringify({ type: "error", message: error.message }));
    }
  });

  ws.on("close", () => {
    student.studentClients.delete(ws);
    if (!student.resetting && student.studentClients.size === 0) markDisconnected(student, "websocket-close");
  });
  ws.on("error", () => ws.close());
}

async function handlePing(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  touchStudent(student);
  broadcastAdmin();
  sendJson(res, { ok: true });
}

async function handleSave(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  const savedAt = saveStudentAnswers(student, body.answers, body.currentScore, body.openQuestion);
  broadcastAdmin();
  sendJson(res, { ok: true, savedAt });
}

async function handleSubmit(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  const submittedAt = submitStudent(student, body.answers, body.currentScore, body.openQuestion, body.files || []);
  broadcastAdmin();
  sendJson(res, { ok: true, submittedAt, uploadedFiles: student.uploadedFiles || [] });
}

async function handleQuestionUpdate(req, res, questionId) {
  const body = await readJsonBody(req);
  try {
    const question = questionBank.updateQuestion(questionId, body);
    if (!question) return sendJson(res, { error: { code: "NOT_FOUND", message: "题目不存在" } }, 404);
    sendJson(res, { data: question });
  } catch (error) {
    const status = error.code === "REVISION_CONFLICT" || error.code === "CONFLICT" ? 409 : error.code === "VALIDATION_ERROR" ? 422 : 500;
    sendJson(res, { error: { code: error.code || "SERVER_ERROR", message: error.message } }, status);
  }
}

async function handleQuestionCreate(req, res) {
  const body = await readJsonBody(req);
  try {
    const question = questionBank.createQuestion(body);
    res.setHeader("Location", `/api/admin/questions/${encodeURIComponent(question.id)}`);
    sendJson(res, { data: question }, 201);
  } catch (error) {
    const status = error.code === "CONFLICT" ? 409 : error.code === "VALIDATION_ERROR" ? 422 : 500;
    sendJson(res, { error: { code: error.code || "SERVER_ERROR", message: error.message } }, status);
  }
}

function touchStudent(student) {
  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  if (wasOffline) logConnection(student, "reconnected");
  writeStudentFiles(student);
}

function saveStudentAnswers(student, answers, currentScore, openQuestion) {
  student.answers = answers || {};
  student.currentScore = questionBank.calculateScore(student.answers);
  student.openQuestion = openQuestion || {};
  student.lastSavedAt = nowIso();
  touchStudent(student);
  writeJson(path.join(student.dir, "answers.json"), {
    student: publicStudent(student),
    answers: student.answers,
    currentScore: student.currentScore,
    openQuestion: student.openQuestion,
    lastSavedAt: student.lastSavedAt
  });
  return student.lastSavedAt;
}

function submitStudent(student, answers, currentScore, openQuestion, files) {
  student.answers = answers || {};
  student.currentScore = questionBank.calculateScore(student.answers);
  student.openQuestion = openQuestion || {};
  student.status = "submitted";
  student.submittedAt = nowIso();
  touchStudent(student);
  const uploadedFiles = saveUploadedFiles(student, files);
  student.uploadedFiles = uploadedFiles;
  writeJson(path.join(student.dir, "answers.json"), {
    student: publicStudent(student),
    answers: student.answers,
    currentScore: student.currentScore,
    openQuestion: student.openQuestion,
    submittedAt: student.submittedAt,
    uploadedFiles
  });
  writeStudentFiles(student);
  return student.submittedAt;
}

function handleStartExam(res) {
  if (!examState.started) {
    examState.started = true;
    examState.startedAt = nowIso();
  }

  for (const student of students.values()) {
    if (student.status === "waiting") {
      student.status = "in_progress";
      writeStudentFiles(student);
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
  clearDirectory(DATA_DIR);
  broadcastExamState();
  broadcastAdmin();
  sendJson(res, { ok: true, exam: examState });
}

function handleAdminSocket(ws) {
  adminClients.add(ws);
  ws.send(JSON.stringify({ type: "snapshot", ...getAdminSnapshot() }));
  ws.on("close", () => adminClients.delete(ws));
  ws.on("error", () => adminClients.delete(ws));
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
    review: student.review || null
  });
}

function handleAdminStudentFile(res, id, savedName) {
  const student = students.get(id);
  if (!student || !student.uploadedFiles?.some((file) => file.savedName === savedName)) {
    return sendJson(res, { error: "File not found" }, 404);
  }
  const target = path.join(student.dir, "open-question", savedName);
  if (!target.startsWith(path.join(student.dir, "open-question"))) return sendJson(res, { error: "Invalid file" }, 400);
  if (!fs.existsSync(target)) return sendJson(res, { error: "File not found" }, 404);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;");
  res.setHeader("X-Content-Type-Options", "nosniff");
  fs.createReadStream(target).pipe(res);
}

async function handleAdminReview(req, res, id) {
  const student = students.get(id);
  if (!student) return sendJson(res, { error: "Not found" }, 404);
  const body = await readJsonBody(req);
  const status = ["unreviewed", "reviewed", "needs_attention"].includes(body.status) ? body.status : "unreviewed";
  student.review = {
    status,
    note: String(body.note || "").slice(0, 500),
    reviewedAt: status === "unreviewed" ? null : nowIso()
  };
  writeJson(path.join(student.dir, "review.json"), student.review);
  broadcastAdmin();
  sendJson(res, { ok: true, review: student.review });
}

function createStudent({ nickname, contact, major }) {
  const id = crypto.randomUUID();
  const dirName = uniqueDirName(`${nickname}_${contact}`);
  const dir = path.join(DATA_DIR, dirName);
  ensureDir(dir);

  const student = {
    id,
    nickname,
    contact,
    major,
    dir,
    dirName,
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
    openQuestion: {},
    logs: [],
    studentClients: new Set()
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
  writeStudentFiles(student);
  broadcastAdmin();
}

function logConnection(student, type, extra = {}) {
  student.logs.push({ type, time: nowIso(), ...extra });
  writeJson(path.join(student.dir, "connection-log.json"), student.logs);
}

function writeStudentFiles(student) {
  writeJson(path.join(student.dir, "profile.json"), publicStudent(student));
  writeJson(path.join(student.dir, "connection-log.json"), student.logs);
}

function saveUploadedFiles(student, files) {
  const dir = path.join(student.dir, "open-question");
  ensureDir(dir);
  const saved = [];

  for (const file of files.slice(0, 8)) {
    if (!file || !file.name || !file.data) continue;
    const safeName = sanitizeFilename(file.name);
    const savedName = `${Date.now()}_${safeName}`;
    const target = path.join(dir, savedName);
    const buffer = Buffer.from(String(file.data), "base64");
    fs.writeFileSync(target, buffer);
    saved.push({
      originalName: file.name,
      savedName,
      size: buffer.length,
      type: file.type || ""
    });
  }

  return saved;
}

function publicStudent(student) {
  const answerIds = Object.keys(student.answers || {}).filter((id) => String(student.answers[id] || "").trim());
  const answerCount = answerIds.length;
  return {
    id: student.id,
    nickname: student.nickname,
    contact: student.contact,
    major: student.major,
    online: student.online,
    hasDisconnected: student.hasDisconnected,
    disconnectCount: student.disconnectCount,
    lastDisconnectAt: student.lastDisconnectAt,
    lastSeenAt: student.lastSeenAt,
    startedAt: student.startedAt,
    lastSavedAt: student.lastSavedAt,
    submittedAt: student.submittedAt,
    status: student.status,
    answerCount,
    currentScore: student.currentScore,
    answerCounts: {
      paperOneHardware: answerIds.filter((id) => id.startsWith("hardware-")).length,
      paperOneSoftware: answerIds.filter((id) => id.startsWith("software-")).length,
      paperOneAi: answerIds.filter((id) => id.startsWith("ai-")).length,
      paperOneC: answerIds.filter((id) => id.startsWith("c-")).length,
      paperOne: answerIds.filter((id) => /^(hardware|software|ai|c)-/.test(id)).length,
      paperTwo: answerIds.filter((id) => id.startsWith("p2-")).length,
      paperThree: answerIds.filter((id) => id.startsWith("p3-")).length
    },
    phase: student.openQuestion?.phase || 1,
    activeModule: student.openQuestion?.activeModule || null,
    questionIndex: student.openQuestion?.questionIndex ?? null,
    dirName: student.dirName,
    uploadedFiles: student.uploadedFiles || [],
    reviewStatus: student.review?.status || "unreviewed",
    reviewedAt: student.review?.reviewedAt || null
  };
}

function getAdminSnapshot() {
  return {
    generatedAt: nowIso(),
    exam: examState,
    students: [...students.values()].map(publicStudent)
  };
}

function broadcastAdmin() {
  const snapshot = getAdminSnapshot();
  for (const client of adminClients) {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "snapshot", ...snapshot }));
  }
}

function broadcastExamState() {
  const data = { exam: examState };
  for (const student of students.values()) {
    for (const client of student.studentClients) {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: "exam_state", ...data }));
    }
  }
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("Request body too large"));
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
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function sendFile(res, file) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    return sendJson(res, { error: "Not found" }, 404);
  }

  const ext = path.extname(file).toLowerCase();
  const contentType = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml"
  }[ext] || "application/octet-stream";

  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  fs.createReadStream(file).pipe(res);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function normalizeScore(value) {
  const score = Number(value);
  return Number.isFinite(score) && score >= 0 ? score : 0;
}

function clearDirectory(dir) {
  ensureDir(dir);
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function sanitizeFilename(input) {
  return String(input).replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
}

function uniqueDirName(base) {
  const cleaned = sanitizeFilename(base).replace(/\s+/g, "_") || "student";
  let candidate = cleaned;
  let index = 1;
  while (fs.existsSync(path.join(DATA_DIR, candidate))) {
    index += 1;
    candidate = `${cleaned}_${index}`;
  }
  return candidate;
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
