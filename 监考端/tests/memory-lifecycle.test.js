const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const password = "memory-lifecycle-password";

test(
  "candidate and answer data disappear when the proctor process exits",
  { timeout: 30000 },
  async () => {
    const tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "studio-exam-memory-lifecycle-"),
    );
    let service;
    try {
      service = await startServer(tempRoot);
      let token = await authenticate(service.baseUrl);
      const registration = await requestJson(
        service.baseUrl,
        "/api/student/register",
        {
          method: "POST",
          body: { nickname: "进程生命周期考生", contact: "13600000000" },
        },
      );
      assert.equal(registration.response.status, 201);
      let snapshot = await requestJson(service.baseUrl, "/api/admin/students", {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(snapshot.data.students.length, 1);

      await stopServer(service.child);
      service = await startServer(tempRoot);
      token = await authenticate(service.baseUrl);
      snapshot = await requestJson(service.baseUrl, "/api/admin/students", {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(snapshot.data.students.length, 0);
      assert.equal(fs.existsSync(path.join(tempRoot, "submissions")), false);
    } finally {
      if (service?.child?.exitCode === null) await stopServer(service.child);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

async function startServer(questionBankDir) {
  let output = "";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: "0",
      ADMIN_PASSWORD: password,
      EXAM_QUESTION_BANK_DIR: questionBankDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const port = await Promise.race([
    new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(
          /Exam system running at http:\/\/0\.0\.0\.0:(\d+)/,
        );
        if (match) resolve(Number(match[1]));
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`Server exited before ready (${code})\n${output}`)),
      );
    }),
    rejectingTimeout(15000, () => `Server startup timed out\n${output}`),
  ]);
  return { child, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    rejectingTimeout(5000, () => "Server shutdown timed out"),
  ]);
}

async function authenticate(baseUrl) {
  const result = await requestJson(baseUrl, "/api/admin/auth", {
    method: "POST",
    body: { password },
  });
  assert.equal(result.response.status, 200);
  return result.data.token;
}

async function requestJson(
  baseUrl,
  pathname,
  { method = "GET", body, headers = {} } = {},
) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { response, data: await response.json() };
}

function rejectingTimeout(milliseconds, getMessage) {
  return new Promise((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error(getMessage())),
      milliseconds,
    );
    timer.unref();
  });
}
