const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { WebSocket } = require("ws");

const STUDENT_COUNT = 100;
const ADMIN_PASSWORD = "release-test-password";
const root = path.resolve(__dirname, "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-exam-release-"));
let child;
let baseUrl;
let wsBaseUrl;
let adminToken;
let serverOutput = "";
const sockets = [];

before(async () => {
  const started = new Promise((resolve, reject) => {
    child = spawn(process.execPath, ["server.js"], {
      cwd: root,
      env: {
        ...process.env,
        PORT: "0",
        ADMIN_PASSWORD,
        EXAM_QUESTION_BANK_DIR: path.join(tempRoot, "question-bank"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      serverOutput += chunk;
      const match = serverOutput.match(
        /Exam system running at http:\/\/0\.0\.0\.0:(\d+)/,
      );
      if (match) resolve(Number(match[1]));
    });
    child.stderr.on("data", (chunk) => {
      serverOutput += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      serverOutput += `\n[server exit code=${code} signal=${signal}]`;
      reject(
        new Error(`Server exited before ready (${code})\n${serverOutput}`),
      );
    });
  });
  const port = await Promise.race([
    started,
    unrefTimeout(15000, () => {
      throw new Error("Server startup timed out");
    }),
  ]);
  baseUrl = `http://127.0.0.1:${port}`;
  wsBaseUrl = `ws://127.0.0.1:${port}`;
  const auth = await jsonRequest("/api/admin/auth", {
    method: "POST",
    body: { password: ADMIN_PASSWORD },
  });
  assert.equal(auth.response.status, 200);
  adminToken = auth.data.token;
});

after(async () => {
  for (const socket of sockets) socket.terminate();
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      unrefTimeout(4000),
    ]);
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test(
  "100 candidates complete the release-critical exam flow",
  { timeout: 60000 },
  async (t) => {
    const metrics = {};

    const registerStarted = performance.now();
    const registrations = await Promise.all(
      Array.from({ length: STUDENT_COUNT }, async (_, index) => {
        const result = await jsonRequest("/api/student/register", {
          method: "POST",
          body: {
            nickname: `并发考生${String(index + 1).padStart(3, "0")}`,
            contact: `1380000${String(index).padStart(4, "0")}`,
          },
        });
        assert.equal(result.response.status, 201);
        assert.match(result.data.studentId, /^[0-9a-f-]{36}$/);
        assert.equal(result.data.studentToken.length, 64);
        return result.data;
      }),
    );
    metrics.registerMs = performance.now() - registerStarted;
    assert.equal(
      new Set(registrations.map((item) => item.studentId)).size,
      STUDENT_COUNT,
    );
    assert.equal(
      fs.existsSync(path.join(tempRoot, "submissions")),
      false,
      "exam data must remain memory-only",
    );

    const bankStarted = performance.now();
    const banks = await Promise.all(
      Array.from({ length: STUDENT_COUNT }, () =>
        fetch(`${baseUrl}/api/question-bank`).then((response) => {
          assert.equal(response.status, 200);
          return response.json();
        }),
      ),
    );
    metrics.questionBankMs = performance.now() - bankStarted;
    assert.ok(
      banks.every((payload) => payload.bank?.paper1?.hardware?.length === 20),
    );
    const adminBank = await adminRequest("/api/admin/question-bank");
    const questionForLock = adminBank.data.bank.questions.find(
      (question) => question.status === "active",
    );
    assert.ok(questionForLock);

    const duplicate = await jsonRequest("/api/student/register", {
      method: "POST",
      body: {
        nickname: registrations[0].student.nickname,
        contact: registrations[0].student.contact,
      },
    });
    assert.equal(duplicate.response.status, 409);

    const invalidSocket = new WebSocket(
      `${wsBaseUrl}/ws/student?studentId=${registrations[0].studentId}&token=invalid`,
    );
    const invalidCloseCode = await new Promise((resolve) =>
      invalidSocket.once("close", resolve),
    );
    assert.equal(invalidCloseCode, 1008);

    const connectStarted = performance.now();
    const clients = await Promise.all(
      registrations.map((registration) => openStudentSocket(registration)),
    );
    sockets.push(...clients.map((client) => client.socket));
    metrics.connectMs = performance.now() - connectStarted;

    const reconnectingIds = new Set(
      registrations.slice(0, 10).map((item) => item.studentId),
    );
    clients.slice(0, 10).forEach((client) => client.socket.terminate());
    await waitForSnapshot((snapshot) =>
      snapshot.students
        .filter((student) => reconnectingIds.has(student.id))
        .every((student) => !student.online && student.hasDisconnected),
    );
    const replacements = await Promise.all(
      registrations
        .slice(0, 10)
        .map((registration) => openStudentSocket(registration)),
    );
    sockets.push(...replacements.map((client) => client.socket));
    replacements.forEach((client, index) => {
      clients[index] = client;
    });
    await waitForSnapshot((snapshot) =>
      snapshot.students
        .filter((student) => reconnectingIds.has(student.id))
        .every((student) => student.online && student.disconnectCount === 1),
    );

    clients[0].send({
      type: "save",
      answers: { "hardware-1": "A" },
      openQuestion: { phase: 1, activeModule: "hardware", questionIndex: 0 },
    });
    const preStartError = await clients[0].waitFor(
      (message) => message.type === "error",
    );
    assert.match(preStartError.message, /尚未开始/);

    const startResult = await adminRequest("/api/admin/exam/start", {
      method: "POST",
    });
    assert.equal(startResult.response.status, 200);
    await Promise.all(
      clients.map((client) =>
        client.waitFor(
          (message) => message.type === "exam_state" && message.exam.started,
        ),
      ),
    );

    const lockedEdit = await adminRequest(
      `/api/admin/questions/${encodeURIComponent(questionForLock.id)}`,
      {
        method: "PATCH",
        body: {
          revision: questionForLock.revision,
          title: questionForLock.title,
        },
      },
    );
    assert.equal(lockedEdit.response.status, 409);
    assert.equal(lockedEdit.data.error.code, "EXAM_STARTED");

    clients[0].send({
      type: "save",
      answers: { "forged-question": "A" },
      openQuestion: { phase: 1 },
    });
    const forgedAnswerError = await clients[0].waitFor(
      (message) => message.type === "error",
    );
    assert.match(forgedAnswerError.message, /无效题目标识/);

    const saveLatencies = await Promise.all(
      clients.map(async (client, index) => {
        const startedAt = performance.now();
        client.send({
          type: "save",
          answers: {
            "hardware-1": index % 2 ? "A" : "B",
            "p3-game": `candidate-${index}`,
          },
          openQuestion: {
            phase: 3,
            activeModule: "hardware",
            questionIndex: 0,
          },
        });
        await client.waitFor((message) => message.type === "saved");
        return performance.now() - startedAt;
      }),
    );
    metrics.saveP95Ms = percentile(saveLatencies, 0.95);

    const onlineSnapshot = await waitForSnapshot(
      (snapshot) =>
        snapshot.students.length === STUDENT_COUNT &&
        snapshot.students.every(
          (student) => student.online && student.answerCount === 2,
        ),
    );
    assert.equal(onlineSnapshot.questionSummary.total, 111);
    assert.deepEqual(onlineSnapshot.questionSummary.counts, {
      paperOneHardware: 20,
      paperOneSoftware: 20,
      paperOneAi: 20,
      paperOneC: 30,
      paperTwo: 20,
      paperThree: 1,
    });
    assert.equal(
      onlineSnapshot.students.filter(
        (student) => student.status === "in_progress",
      ).length,
      STUDENT_COUNT,
    );

    const submitLatencies = await Promise.all(
      clients.map(async (client, index) => {
        const startedAt = performance.now();
        client.send({
          type: "submit",
          answers: {
            "hardware-1": index % 2 ? "A" : "B",
            "p3-game": `candidate-${index}`,
          },
          openQuestion: {
            phase: 3,
            activeModule: "hardware",
            questionIndex: 0,
          },
          files: [],
        });
        await client.waitFor((message) => message.type === "submitted");
        return performance.now() - startedAt;
      }),
    );
    metrics.submitP95Ms = percentile(submitLatencies, 0.95);

    clients[0].send({ type: "save", answers: {}, openQuestion: { phase: 1 } });
    const postSubmitError = await clients[0].waitFor(
      (message) => message.type === "error",
    );
    assert.match(postSubmitError.message, /已经提交/);

    const submittedSnapshot = await waitForSnapshot(
      (snapshot) =>
        snapshot.students.length === STUDENT_COUNT &&
        snapshot.students.every((student) => student.status === "submitted"),
    );
    assert.equal(submittedSnapshot.students.length, STUDENT_COUNT);

    clients[20].socket.terminate();
    const submittedOfflineSnapshot = await waitForSnapshot((snapshot) => {
      const student = snapshot.students.find(
        (item) => item.id === registrations[20].studentId,
      );
      return student && !student.online;
    });
    const submittedOfflineStudent = submittedOfflineSnapshot.students.find(
      (item) => item.id === registrations[20].studentId,
    );
    assert.equal(submittedOfflineStudent.hasDisconnected, false);
    assert.equal(submittedOfflineStudent.disconnectCount, 0);

    const review = await adminRequest(
      `/api/admin/student/${registrations[0].studentId}/review`,
      { method: "POST", body: { score: 80 } },
    );
    assert.equal(review.response.status, 200);
    const detail = await adminRequest(
      `/api/admin/student/${registrations[0].studentId}`,
    );
    assert.equal(detail.data.student.paperThreeScore, 80);
    assert.equal(
      detail.data.student.currentScore,
      detail.data.student.objectiveScore + 80,
    );

    const csvResponse = await fetch(`${baseUrl}/api/admin/results.csv`, {
      headers: adminHeaders(),
    });
    const csv = await csvResponse.text();
    assert.equal(csvResponse.status, 200);
    assert.match(csv, /并发考生001/);
    assert.match(csv, /第三卷分数/);

    const resetPromises = clients
      .filter((_, index) => index !== 20)
      .map((client) => client.waitFor((message) => message.type === "reset"));
    const resetResult = await adminRequest("/api/admin/exam/reset", {
      method: "POST",
    });
    assert.equal(resetResult.response.status, 200);
    await Promise.all(resetPromises);
    const emptySnapshot = await waitForSnapshot(
      (snapshot) => snapshot.students.length === 0 && !snapshot.exam.started,
    );
    assert.equal(emptySnapshot.students.length, 0);

    t.diagnostic(JSON.stringify(metrics));
    assert.ok(
      metrics.registerMs < 8000,
      `registration took ${metrics.registerMs.toFixed(0)} ms`,
    );
    assert.ok(
      metrics.questionBankMs < 5000,
      `question-bank fan-out took ${metrics.questionBankMs.toFixed(0)} ms`,
    );
    assert.ok(
      metrics.connectMs < 8000,
      `websocket connect took ${metrics.connectMs.toFixed(0)} ms`,
    );
    assert.ok(
      metrics.saveP95Ms < 3000,
      `save p95 was ${metrics.saveP95Ms.toFixed(0)} ms`,
    );
    assert.ok(
      metrics.submitP95Ms < 3000,
      `submit p95 was ${metrics.submitP95Ms.toFixed(0)} ms`,
    );
  },
);

test("HTTP and static security boundaries are enforced", async () => {
  assertServerAlive();
  const traversal = await fetch(`${baseUrl}/..%2Fserver.js`);
  assert.equal(traversal.status, 404);
  const admin = await fetch(`${baseUrl}/api/admin/students`);
  assert.equal(admin.status, 401);
  const page = await fetch(`${baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(
    page.headers.get("content-security-policy"),
    /default-src 'self'/,
  );
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");

  const malformed = await fetch(`${baseUrl}/api/student/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{broken",
  }).catch((error) => {
    throw new Error(`${error.message}\n${serverOutput}`);
  });
  assert.equal(malformed.status, 400);
});

test("submission validation is atomic and HTML preview remains authenticated", async () => {
  assertServerAlive();
  const registration = await jsonRequest("/api/student/register", {
    method: "POST",
    body: { nickname: "上传验证考生", contact: "13900000000" },
  });
  assert.equal(registration.response.status, 201);
  const client = await openStudentSocket(registration.data);
  sockets.push(client.socket);

  const prematureReview = await adminRequest(
    `/api/admin/student/${registration.data.studentId}/review`,
    { method: "POST", body: { score: 10 } },
  );
  assert.equal(prematureReview.response.status, 409);
  await adminRequest("/api/admin/exam/start", { method: "POST" });
  await client.waitFor(
    (message) => message.type === "exam_state" && message.exam.started,
  );

  client.send({
    type: "submit",
    answers: { "p3-game": "invalid extension" },
    openQuestion: { phase: 3 },
    files: [
      {
        name: "answer.txt",
        type: "text/plain",
        data: Buffer.from("hello").toString("base64"),
      },
    ],
  });
  assert.match(
    (await client.waitFor((message) => message.type === "error")).message,
    /HTML/,
  );
  let detail = await adminRequest(
    `/api/admin/student/${registration.data.studentId}`,
  );
  assert.equal(detail.data.student.status, "in_progress");
  assert.equal(detail.data.student.answerCount, 0);

  client.send({
    type: "submit",
    answers: { "p3-game": "invalid base64" },
    openQuestion: { phase: 3 },
    files: [{ name: "answer.html", type: "text/html", data: "not-base64" }],
  });
  assert.match(
    (await client.waitFor((message) => message.type === "error")).message,
    /编码无效/,
  );
  detail = await adminRequest(
    `/api/admin/student/${registration.data.studentId}`,
  );
  assert.equal(detail.data.student.status, "in_progress");

  const html =
    "<!doctype html><title>safe preview</title><script>top.location='https://example.com'</script>";
  client.send({
    type: "submit",
    answers: { "p3-game": "valid html" },
    openQuestion: { phase: 3 },
    files: [
      {
        name: "answer.html",
        type: "text/html",
        data: Buffer.from(html).toString("base64"),
      },
    ],
  });
  await client.waitFor((message) => message.type === "submitted");
  detail = await adminRequest(
    `/api/admin/student/${registration.data.studentId}`,
  );
  const savedName = detail.data.uploadedFiles[0].savedName;
  const filePath = `/api/admin/student/${registration.data.studentId}/file/${encodeURIComponent(savedName)}`;
  assert.equal((await fetch(`${baseUrl}${filePath}`)).status, 401);
  const preview = await fetch(`${baseUrl}${filePath}`, {
    headers: adminHeaders(),
  });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-security-policy"), /^sandbox;/);
  assert.equal(await preview.text(), html);

  await adminRequest("/api/admin/exam/reset", { method: "POST" });
});

async function openStudentSocket(registration) {
  const socket = new WebSocket(
    `${wsBaseUrl}/ws/student?studentId=${encodeURIComponent(registration.studentId)}&token=${encodeURIComponent(registration.studentToken)}`,
  );
  const queue = [];
  const waiters = [];
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    const waiterIndex = waiters.findIndex((waiter) =>
      waiter.predicate(message),
    );
    if (waiterIndex >= 0) waiters.splice(waiterIndex, 1)[0].resolve(message);
    else queue.push(message);
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    send(message) {
      socket.send(JSON.stringify(message));
    },
    waitFor(predicate, timeout = 10000) {
      const queueIndex = queue.findIndex(predicate);
      if (queueIndex >= 0)
        return Promise.resolve(queue.splice(queueIndex, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve: (message) => {
            clearTimeout(timer);
            resolve(message);
          },
        };
        const timer = setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error("Timed out waiting for WebSocket message"));
        }, timeout);
        waiters.push(waiter);
      });
    },
  };
}

async function waitForSnapshot(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await adminRequest("/api/admin/students");
    if (result.response.ok && predicate(result.data)) return result.data;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for admin snapshot");
}

async function adminRequest(url, options = {}) {
  return jsonRequest(url, {
    ...options,
    headers: { ...adminHeaders(), ...(options.headers || {}) },
  });
}

function adminHeaders() {
  return { Authorization: `Bearer ${adminToken}` };
}

async function jsonRequest(url, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)
  ];
}

function unrefTimeout(milliseconds, callback = () => {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(callback());
      } catch (error) {
        reject(error);
      }
    }, milliseconds);
    timer.unref();
  });
}

function assertServerAlive() {
  assert.equal(
    child?.exitCode,
    null,
    `server exited unexpectedly\n${serverOutput}`,
  );
}
