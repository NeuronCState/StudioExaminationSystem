const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.PORT = "3210";
process.env.ADMIN_PASSWORD = "e2e-release-password";
const questionBankDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "studio-exam-e2e-question-bank-"),
);
process.env.EXAM_QUESTION_BANK_DIR = questionBankDir;
process.once("exit", () =>
  fs.rmSync(questionBankDir, { recursive: true, force: true }),
);

require("../server");
