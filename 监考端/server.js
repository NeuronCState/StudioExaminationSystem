const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, "submissions");
const PUBLIC_DIR = path.join(__dirname, "public");
const PING_TIMEOUT_MS = 15000;
const BODY_LIMIT = 30 * 1024 * 1024;

ensureDir(DATA_DIR);

const students = new Map();
const adminClients = new Set();
const examState = {
  started: false,
  startedAt: null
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

    if (req.method === "GET" && url.pathname.startsWith("/api/student/events")) {
      return handleStudentEvents(req, res, url);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/events") {
      return handleAdminEvents(req, res);
    }

    if (req.method === "GET" && url.pathname === "/api/admin/students") {
      return sendJson(res, getAdminSnapshot());
    }

    if (req.method === "GET" && url.pathname === "/api/exam/state") {
      return sendJson(res, { exam: examState });
    }

    if (req.method === "GET" && url.pathname === "/api/question-bank") {
      return sendJson(res, { markdown: fs.readFileSync(path.join(__dirname, "..", "考题内容", "工作室入学考试-学生版.md"), "utf8") });
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/admin/student/")) {
      const id = decodeURIComponent(url.pathname.replace("/api/admin/student/", ""));
      return handleAdminStudent(res, id);
    }

    if (req.method === "POST" && url.pathname === "/api/admin/exam/start") {
      return handleStartExam(res);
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

function handleStudentEvents(req, res, url) {
  const studentId = String(url.searchParams.get("studentId") || "");
  const student = students.get(studentId);
  if (!student) {
    return sendJson(res, { error: "Invalid studentId" }, 404);
  }

  setupSse(res);
  student.studentClients.add(res);
  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  logConnection(student, wasOffline && student.hasConnected ? "reconnected" : "connected");
  student.hasConnected = true;
  writeStudentFiles(student);
  sendSse(res, "student", publicStudent(student));
  sendSse(res, "exam_state", { exam: examState });
  broadcastAdmin();

  req.on("close", () => {
    student.studentClients.delete(res);
    if (student.studentClients.size === 0) {
      markDisconnected(student, "sse-close");
    }
  });
}

async function handlePing(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  const wasOffline = !student.online;
  student.online = true;
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  if (wasOffline) logConnection(student, "reconnected");
  writeStudentFiles(student);
  broadcastAdmin();
  sendJson(res, { ok: true });
}

async function handleSave(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  student.answers = body.answers || {};
  student.openQuestion = body.openQuestion || {};
  student.lastSavedAt = nowIso();
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();
  writeJson(path.join(student.dir, "answers.json"), {
    student: publicStudent(student),
    answers: student.answers,
    openQuestion: student.openQuestion,
    lastSavedAt: student.lastSavedAt
  });
  writeStudentFiles(student);
  broadcastAdmin();
  sendJson(res, { ok: true, savedAt: student.lastSavedAt });
}

async function handleSubmit(req, res) {
  const body = await readJsonBody(req);
  const student = students.get(String(body.studentId || ""));
  if (!student) return sendJson(res, { error: "Invalid studentId" }, 404);

  student.answers = body.answers || {};
  student.openQuestion = body.openQuestion || {};
  student.status = "submitted";
  student.submittedAt = nowIso();
  student.lastSeenAt = nowIso();
  student.lastPingAt = Date.now();

  const uploadedFiles = saveUploadedFiles(student, body.files || []);
  writeJson(path.join(student.dir, "answers.json"), {
    student: publicStudent(student),
    answers: student.answers,
    openQuestion: student.openQuestion,
    submittedAt: student.submittedAt,
    uploadedFiles
  });
  writeStudentFiles(student);
  broadcastAdmin();
  sendJson(res, { ok: true, submittedAt: student.submittedAt, uploadedFiles });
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

function handleAdminEvents(req, res) {
  setupSse(res);
  adminClients.add(res);
  sendSse(res, "snapshot", getAdminSnapshot());
  req.on("close", () => {
    adminClients.delete(res);
  });
}

function handleAdminStudent(res, id) {
  const student = students.get(id);
  if (!student) return sendJson(res, { error: "Not found" }, 404);
  sendJson(res, {
    student: publicStudent(student),
    answers: student.answers,
    openQuestion: student.openQuestion,
    logs: student.logs
  });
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
  const answerCount = Object.keys(student.answers || {}).length;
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
    phase: student.openQuestion?.phase || 1,
    activeModule: student.openQuestion?.activeModule || null,
    questionIndex: student.openQuestion?.questionIndex ?? null,
    dirName: student.dirName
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
    sendSse(client, "snapshot", snapshot);
  }
}

function broadcastExamState() {
  const data = { exam: examState };
  for (const student of students.values()) {
    for (const client of student.studentClients) {
      sendSse(client, "exam_state", data);
    }
  }
}

function setupSse(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.write(": connected\n\n");
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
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
