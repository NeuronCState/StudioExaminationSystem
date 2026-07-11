const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const BANK_ID = "2026-admission-v1";
const SEED_DATABASE_PATH = path.join(__dirname, "question-bank.seed.db");
const QUESTION_STATUSES = new Set(["draft", "active", "retired"]);
const MODULES_BY_PAPER = new Map([
  [1, new Set(["hardware", "software", "ai", "c"])],
  [2, new Set(["code"])],
  [3, new Set(["open"])],
]);

function openQuestionBank({ dataDir, seedDatabasePath = SEED_DATABASE_PATH }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const databasePath = path.join(dataDir, "exam.db");
  if (!fs.existsSync(databasePath)) {
    if (!fs.existsSync(seedDatabasePath))
      throw new Error(`找不到题库种子数据库：${seedDatabasePath}`);
    fs.copyFileSync(seedDatabasePath, databasePath);
  }
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS question_banks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY, bank_id TEXT NOT NULL REFERENCES question_banks(id),
      paper INTEGER NOT NULL, module TEXT NOT NULL, number INTEGER NOT NULL,
      type TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL DEFAULT '', points INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('draft','active','retired')),
      answer TEXT, position INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS questions_bank_position ON questions(bank_id, position);
    CREATE INDEX IF NOT EXISTS questions_bank_paper_module ON questions(bank_id, paper, module, status);
    CREATE TABLE IF NOT EXISTS question_options (
      question_id TEXT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      option_key TEXT NOT NULL, option_text TEXT NOT NULL, position INTEGER NOT NULL,
      PRIMARY KEY (question_id, option_key)
    );
    CREATE TABLE IF NOT EXISTS paper_documents (
      bank_id TEXT NOT NULL REFERENCES question_banks(id) ON DELETE CASCADE,
      paper INTEGER NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (bank_id, paper)
    );
  `);

  const count = db
    .prepare("SELECT COUNT(*) AS count FROM questions WHERE bank_id = ?")
    .get(BANK_ID).count;
  if (count === 0) {
    db.close();
    throw new Error("题库数据库为空，请恢复 question-bank.seed.db");
  }

  let scoringRules = getScoringRules(db);
  const refreshScoringRules = () => {
    scoringRules = getScoringRules(db);
  };

  return {
    getPublicBank: () => getPublicBank(db),
    getAdminBank: () => getAdminBank(db),
    calculateScore: (answers) => calculateScore(scoringRules, answers),
    calculateScoreBreakdown: (answers) =>
      calculateScoreBreakdown(scoringRules, answers),
    createQuestion: (input) => {
      const question = createQuestion(db, input);
      refreshScoringRules();
      return question;
    },
    updateQuestion: (id, input) => {
      const question = updateQuestion(db, id, input);
      if (question) refreshScoringRules();
      return question;
    },
    close: () => db.close(),
  };
}

function getPublicBank(db) {
  const rows = db
    .prepare(
      "SELECT * FROM questions WHERE bank_id = ? AND status = 'active' ORDER BY position",
    )
    .all(BANK_ID);
  const options = getOptions(db);
  const byId = groupOptions(options);
  const bank = {
    version: BANK_ID,
    revision:
      db.prepare("SELECT version FROM question_banks WHERE id = ?").get(BANK_ID)
        ?.version || 1,
    paper1: { hardware: [], software: [], ai: [], c: [] },
    paper2: [],
    paper3: [],
  };
  for (const row of rows) {
    const question = publicQuestion(row, byId[row.id] || []);
    if (row.paper === 1) {
      if (!bank.paper1[row.module])
        throw new Error(`题库包含无效模块：${row.module}`);
      bank.paper1[row.module].push(question);
    } else if (row.paper === 2) bank.paper2.push(question);
    else if (row.paper === 3) bank.paper3.push(question);
    else throw new Error(`题库包含无效试卷编号：${row.paper}`);
  }
  return bank;
}

function getAdminBank(db) {
  const rows = db
    .prepare("SELECT * FROM questions WHERE bank_id = ? ORDER BY position")
    .all(BANK_ID);
  const byId = groupOptions(getOptions(db));
  return {
    id: BANK_ID,
    questions: rows.map((row) => ({
      ...publicQuestion(row, byId[row.id] || []),
      answer: row.answer,
      status: row.status,
      points: row.points,
      revision: row.revision,
    })),
    paperThreeInstructions:
      db
        .prepare(
          "SELECT content FROM paper_documents WHERE bank_id = ? AND paper = 3",
        )
        .get(BANK_ID)?.content || "",
  };
}

function getOptions(db) {
  return db
    .prepare(
      `SELECT question_options.* FROM question_options
       JOIN questions ON questions.id = question_options.question_id
       WHERE questions.bank_id = ?
       ORDER BY question_options.question_id, question_options.position`,
    )
    .all(BANK_ID);
}
function groupOptions(options) {
  return options.reduce((grouped, option) => {
    (grouped[option.question_id] ||= []).push({
      key: option.option_key,
      text: option.option_text,
    });
    return grouped;
  }, {});
}
function publicQuestion(row, choices) {
  return {
    id: row.id,
    paper: row.paper,
    module: row.module,
    number: row.number,
    type: row.type,
    title: row.title,
    description: row.description,
    code: row.code,
    choices,
  };
}

function getScoringRules(db) {
  return db
    .prepare(
      `SELECT questions.id, questions.paper, questions.answer, questions.points
       FROM questions
       WHERE questions.bank_id = ?
         AND questions.status = 'active'
         AND questions.answer IS NOT NULL
         AND (
           questions.paper = 2 OR EXISTS (
             SELECT 1 FROM question_options WHERE question_options.question_id = questions.id
           )
         )`,
    )
    .all(BANK_ID);
}

function calculateScore(scoringRules, answers) {
  return calculateScoreBreakdown(scoringRules, answers).objectiveScore;
}

function calculateScoreBreakdown(scoringRules, answers) {
  const submitted = answers && typeof answers === "object" ? answers : {};
  let paperOneRawScore = 0;
  let paperTwoScore = 0;
  for (const row of scoringRules) {
    if (normalizeComparableAnswer(submitted[row.id]) !== row.answer) continue;
    if (row.paper === 1) paperOneRawScore += row.points;
    else if (row.paper === 2) paperTwoScore += row.points;
  }
  const paperOneBaseScore = Math.min(20, paperOneRawScore);
  const paperOneBonusScore = Math.min(
    40,
    Math.max(0, paperOneRawScore - paperOneBaseScore),
  );
  const objectiveBaseScore = paperOneBaseScore + paperTwoScore;
  return {
    paperOneRawScore,
    paperOneBaseScore,
    paperOneBonusScore,
    paperTwoScore,
    objectiveBaseScore,
    objectiveScore: objectiveBaseScore + paperOneBonusScore,
  };
}

function normalizeComparableAnswer(value) {
  return String(value ?? "").trim();
}

function updateQuestion(db, id, rawInput) {
  const input = objectInput(rawInput);
  const existing = db
    .prepare("SELECT * FROM questions WHERE id = ? AND bank_id = ?")
    .get(id, BANK_ID);
  if (!existing) return null;
  if (Number(input.revision) !== existing.revision) {
    const error = new Error("题目已被其他修改覆盖，请刷新后重试");
    error.code = "REVISION_CONFLICT";
    throw error;
  }
  const status = input.status ?? existing.status;
  if (!QUESTION_STATUSES.has(status)) throw validationError("无效题目状态");
  validateQuestionLocation(existing.paper, existing.module);
  const now = new Date().toISOString();
  const title = boundedText(input.title ?? existing.title, "题干", 500, true);
  const description = boundedText(
    input.description ?? existing.description,
    "题目描述",
    100000,
  );
  const code = boundedText(input.code ?? existing.code, "题目代码", 100000);
  const type = boundedText(input.type ?? existing.type, "题型", 40, true);
  const points = Number(input.points ?? existing.points);
  if (!Number.isInteger(points) || points < 0 || points > 1000)
    throw validationError("分值必须是 0 到 1000 之间的整数");
  const answer = nullableText(
    input.answer === undefined ? existing.answer : input.answer,
    "正确答案",
    20000,
  );
  const existingChoices = getQuestionOptions(db, id);
  const choices =
    input.choices === undefined
      ? existingChoices
      : validateChoices(input.choices);
  validateAnswer(choices, answer);
  db.transaction(() => {
    db.prepare(
      `UPDATE questions SET type = ?, title = ?, description = ?, code = ?, points = ?, status = ?, answer = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
    ).run(type, title, description, code, points, status, answer, now, id);
    if (input.choices !== undefined) {
      db.prepare("DELETE FROM question_options WHERE question_id = ?").run(id);
      const insert = db.prepare(
        "INSERT INTO question_options (question_id, option_key, option_text, position) VALUES (?, ?, ?, ?)",
      );
      choices.forEach((choice, index) =>
        insert.run(id, choice.key, choice.text, index),
      );
    }
    touchQuestionBank(db, now);
  })();
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id);
}

function createQuestion(db, rawInput) {
  const input = objectInput(rawInput);
  const id = String(input.id || "").trim();
  const paper = Number(input.paper);
  const module = String(input.module || "").trim();
  const number = Number(input.number);
  const title = boundedText(input.title, "题干", 500, true);
  const description = boundedText(input.description, "题目描述", 100000);
  const code = boundedText(input.code, "题目代码", 100000);
  const points = Number(input.points ?? 1);
  if (
    !/^[a-z0-9]+-[a-z0-9-]+$/i.test(id) ||
    id.length > 64 ||
    !Number.isInteger(number) ||
    number < 1 ||
    number > 10000 ||
    !Number.isInteger(points) ||
    points < 0 ||
    points > 1000
  ) {
    throw validationError("题目字段不完整或格式不正确");
  }
  validateQuestionLocation(paper, module);
  if (db.prepare("SELECT 1 FROM questions WHERE id = ?").get(id)) {
    const error = new Error("题目 ID 已存在");
    error.code = "CONFLICT";
    throw error;
  }
  const status = input.status ?? "draft";
  if (!QUESTION_STATUSES.has(status)) throw validationError("无效题目状态");
  const choices = validateChoices(input.choices || []);
  const answer = nullableText(input.answer, "正确答案", 20000);
  validateAnswer(choices, answer);
  const type = boundedText(
    input.type || (choices.length ? "选择题" : "作答题"),
    "题型",
    40,
    true,
  );
  const position = db
    .prepare(
      "SELECT COALESCE(MAX(position), -1) + 1 AS position FROM questions WHERE bank_id = ?",
    )
    .get(BANK_ID).position;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO questions (id, bank_id, paper, module, number, type, title, description, code, points, status, answer, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      BANK_ID,
      paper,
      module,
      number,
      type,
      title,
      description,
      code,
      points,
      status,
      answer,
      position,
      now,
      now,
    );
    const insert = db.prepare(
      "INSERT INTO question_options (question_id, option_key, option_text, position) VALUES (?, ?, ?, ?)",
    );
    choices.forEach((choice, index) =>
      insert.run(id, choice.key, choice.text, index),
    );
    touchQuestionBank(db, now);
  })();
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id);
}

function validateChoices(value) {
  if (!Array.isArray(value)) {
    throw validationError("选项必须是数组");
  }
  if (value.length > 20) throw validationError("单题选项不能超过 20 个");
  const choices = value.map((choice) => ({
    key: boundedText(choice?.key, "选项键", 20, true),
    text: boundedText(choice?.text, "选项内容", 2000, true),
  }));
  if (
    choices.some((choice) => !choice.key || !choice.text) ||
    new Set(choices.map((choice) => choice.key)).size !== choices.length
  ) {
    throw validationError("选项内容不能为空，且选项键不能重复");
  }
  return choices;
}

function getQuestionOptions(db, questionId) {
  return db
    .prepare(
      "SELECT option_key AS key, option_text AS text FROM question_options WHERE question_id = ? ORDER BY position",
    )
    .all(questionId);
}

function validateQuestionLocation(paper, module) {
  if (!MODULES_BY_PAPER.get(paper)?.has(module))
    throw validationError("试卷与题目模块不匹配");
}

function validateAnswer(choices, answer) {
  if (
    choices.length &&
    answer &&
    !choices.some((choice) => choice.key === answer)
  )
    throw validationError("正确答案不在选项中");
  if (!answer) throw validationError("每道题都必须设置正确答案或参考答案");
}

function objectInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw validationError("题目请求格式错误");
  return value;
}

function boundedText(value, label, maxLength, required = false) {
  const text = String(value ?? "").trim();
  if ((required && !text) || text.length > maxLength)
    throw validationError(`${label}格式不正确或内容过长`);
  return text;
}

function nullableText(value, label, maxLength) {
  const text = boundedText(value, label, maxLength);
  return text || null;
}

function touchQuestionBank(db, now) {
  db.prepare(
    "UPDATE question_banks SET version = version + 1, updated_at = ? WHERE id = ?",
  ).run(now, BANK_ID);
}

function validationError(message) {
  const error = new Error(message);
  error.code = "VALIDATION_ERROR";
  return error;
}

module.exports = { openQuestionBank };
