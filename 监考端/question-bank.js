const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const BANK_ID = "2026-admission-v1";

function openQuestionBank({ dataDir, studentMarkdownPath, teacherMarkdownPath }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, "exam.db"));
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

  const count = db.prepare("SELECT COUNT(*) AS count FROM questions WHERE bank_id = ?").get(BANK_ID).count;
  if (count === 0) seedFromMarkdown(db, studentMarkdownPath, teacherMarkdownPath);

  return {
    getPublicBank: () => getPublicBank(db),
    getAdminBank: () => getAdminBank(db),
    calculateScore: (answers) => calculateScore(db, answers),
    createQuestion: (input) => createQuestion(db, input),
    updateQuestion: (id, input) => updateQuestion(db, id, input),
    close: () => db.close()
  };
}

function seedFromMarkdown(db, studentPath, teacherPath) {
  const student = fs.readFileSync(studentPath, "utf8");
  const teacher = fs.readFileSync(teacherPath, "utf8");
  const parsed = parseBank(student);
  const answers = parseAnswerKey(teacher);
  const now = new Date().toISOString();
  const insert = db.transaction(() => {
    db.prepare("INSERT INTO question_banks (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run(BANK_ID, "2026年301工作室入学考试", now, now);
    const insertQuestion = db.prepare(`INSERT INTO questions
      (id, bank_id, paper, module, number, type, title, description, code, points, status, answer, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`);
    const insertOption = db.prepare("INSERT INTO question_options (question_id, option_key, option_text, position) VALUES (?, ?, ?, ?)");
    let position = 0;
    for (const [module, questions] of Object.entries(parsed.paper1)) {
      for (const question of questions) insertQuestionWithOptions(insertQuestion, insertOption, question, 1, module, answers[question.id], position++, now);
    }
    for (const question of parsed.paper2) insertQuestionWithOptions(insertQuestion, insertOption, question, 2, "code", answers[question.id], position++, now);
    for (const question of parsed.paper3) insertQuestionWithOptions(insertQuestion, insertOption, question, 3, "open", null, position++, now);
    db.prepare("INSERT INTO paper_documents (bank_id, paper, content, updated_at) VALUES (?, 3, ?, ?)")
      .run(BANK_ID, parsed.paper3Document, now);
  });
  insert();
}

function insertQuestionWithOptions(statement, optionStatement, question, paper, module, answer, position, now) {
  statement.run(question.id, BANK_ID, paper, module, question.number, question.type, question.title, question.description, question.code, paper === 2 ? 5 : 1, answer || null, position, now, now);
  question.choices.forEach((choice, index) => optionStatement.run(question.id, choice.key, choice.text, index));
}

function getPublicBank(db) {
  const rows = db.prepare("SELECT * FROM questions WHERE bank_id = ? AND status = 'active' ORDER BY position").all(BANK_ID);
  const options = getOptions(db);
  const byId = groupOptions(options);
  const bank = { version: BANK_ID, paper1: { hardware: [], software: [], ai: [], c: [] }, paper2: [], paper3: [] };
  for (const row of rows) {
    const question = publicQuestion(row, byId[row.id] || []);
    if (row.paper === 1) bank.paper1[row.module].push(question);
    else if (row.paper === 2) bank.paper2.push(question);
    else bank.paper3.push(question);
  }
  return bank;
}

function getAdminBank(db) {
  const rows = db.prepare("SELECT * FROM questions WHERE bank_id = ? ORDER BY position").all(BANK_ID);
  const byId = groupOptions(getOptions(db));
  return {
    id: BANK_ID,
    questions: rows.map((row) => ({ ...publicQuestion(row, byId[row.id] || []), answer: row.answer, status: row.status, points: row.points, revision: row.revision })),
    paperThreeInstructions: db.prepare("SELECT content FROM paper_documents WHERE bank_id = ? AND paper = 3").get(BANK_ID)?.content || ""
  };
}

function getOptions(db) { return db.prepare("SELECT * FROM question_options ORDER BY question_id, position").all(); }
function groupOptions(options) {
  return options.reduce((grouped, option) => {
    (grouped[option.question_id] ||= []).push({ key: option.option_key, text: option.option_text });
    return grouped;
  }, {});
}
function publicQuestion(row, choices) {
  return { id: row.id, paper: row.paper, module: row.module, number: row.number, type: row.type, title: row.title, description: row.description, code: row.code, choices };
}

function calculateScore(db, answers) {
  const submitted = answers && typeof answers === "object" ? answers : {};
  let score = 0;
  for (const row of db.prepare("SELECT id, answer, points FROM questions WHERE bank_id = ? AND status = 'active' AND answer IS NOT NULL").all(BANK_ID)) {
    if (String(submitted[row.id] || "").trim() === row.answer) score += row.points;
  }
  return score;
}

function updateQuestion(db, id, input) {
  const existing = db.prepare("SELECT * FROM questions WHERE id = ? AND bank_id = ?").get(id, BANK_ID);
  if (!existing) return null;
  if (Number(input.revision) !== existing.revision) {
    const error = new Error("题目已被其他修改覆盖，请刷新后重试"); error.code = "REVISION_CONFLICT"; throw error;
  }
  const allowedStatus = new Set(["draft", "active", "retired"]);
  const status = input.status ?? existing.status;
  if (!allowedStatus.has(status)) { const error = new Error("无效题目状态"); error.code = "VALIDATION_ERROR"; throw error; }
  const now = new Date().toISOString();
  const title = String(input.title ?? existing.title).trim();
  const points = Number(input.points ?? existing.points);
  if (!title || !Number.isInteger(points) || points < 0) { const error = new Error("题干和分值不合法"); error.code = "VALIDATION_ERROR"; throw error; }
  const choices = input.choices === undefined ? null : validateChoices(input.choices, input.answer ?? existing.answer);
  db.transaction(() => {
    db.prepare(`UPDATE questions SET title = ?, description = ?, code = ?, points = ?, status = ?, answer = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(title, String(input.description ?? existing.description), String(input.code ?? existing.code), points, status, input.answer ?? existing.answer, now, id);
    if (choices) {
      db.prepare("DELETE FROM question_options WHERE question_id = ?").run(id);
      const insert = db.prepare("INSERT INTO question_options (question_id, option_key, option_text, position) VALUES (?, ?, ?, ?)");
      choices.forEach((choice, index) => insert.run(id, choice.key, choice.text, index));
    }
  })();
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id);
}

function createQuestion(db, input) {
  const id = String(input.id || "").trim();
  const paper = Number(input.paper);
  const module = String(input.module || "").trim();
  const number = Number(input.number);
  const title = String(input.title || "").trim();
  const points = Number(input.points ?? 1);
  if (!/^[a-z0-9]+-[a-z0-9-]+$/i.test(id) || ![1, 2, 3].includes(paper) || !module || !Number.isInteger(number) || !title || !Number.isInteger(points) || points < 0) {
    const error = new Error("题目字段不完整或格式不正确"); error.code = "VALIDATION_ERROR"; throw error;
  }
  if (db.prepare("SELECT 1 FROM questions WHERE id = ?").get(id)) { const error = new Error("题目 ID 已存在"); error.code = "CONFLICT"; throw error; }
  const status = input.status ?? "draft";
  if (!new Set(["draft", "active", "retired"]).has(status)) { const error = new Error("无效题目状态"); error.code = "VALIDATION_ERROR"; throw error; }
  const choices = validateChoices(input.choices || [], input.answer);
  const position = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM questions WHERE bank_id = ?").get(BANK_ID).position;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO questions (id, bank_id, paper, module, number, type, title, description, code, points, status, answer, position, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, BANK_ID, paper, module, number, String(input.type || (choices.length ? "选择题" : "作答题")), title, String(input.description || ""), String(input.code || ""), points, status, input.answer || null, position, now, now);
    const insert = db.prepare("INSERT INTO question_options (question_id, option_key, option_text, position) VALUES (?, ?, ?, ?)");
    choices.forEach((choice, index) => insert.run(id, choice.key, choice.text, index));
  })();
  return db.prepare("SELECT * FROM questions WHERE id = ?").get(id);
}

function validateChoices(value, answer) {
  if (!Array.isArray(value)) { const error = new Error("选项必须是数组"); error.code = "VALIDATION_ERROR"; throw error; }
  const choices = value.map((choice) => ({ key: String(choice.key || "").trim(), text: String(choice.text || "").trim() }));
  if (choices.some((choice) => !choice.key || !choice.text) || new Set(choices.map((choice) => choice.key)).size !== choices.length) {
    const error = new Error("选项内容不能为空，且选项键不能重复"); error.code = "VALIDATION_ERROR"; throw error;
  }
  if (answer && choices.length && !choices.some((choice) => choice.key === answer)) { const error = new Error("正确答案不在选项中"); error.code = "VALIDATION_ERROR"; throw error; }
  return choices;
}

function parseBank(markdown) {
  const firstStart = markdown.indexOf("# 第一卷");
  const secondStart = markdown.indexOf("# 第二卷", firstStart);
  const thirdStart = markdown.indexOf("# 第三卷", secondStart);
  const first = markdown.slice(firstStart, secondStart);
  const second = markdown.slice(secondStart, thirdStart);
  const third = markdown.slice(thirdStart);
  return {
    paper1: {
      hardware: parseQuestions(section(first, "## 第一部分：硬件开发", "## 第二部分：软件开发"), "hardware"),
      software: parseQuestions(section(first, "## 第二部分：软件开发", "## 第三部分：人工智能"), "software"),
      ai: parseQuestions(section(first, "## 第三部分：人工智能", "## 第四部分：C 语言基础"), "ai"),
      c: parseQuestions(section(first, "## 第四部分：C 语言基础"), "c")
    },
    paper2: parseQuestions(second, "p2"),
    paper3: [{ id: "p3-game", number: 1, type: "实践任务", title: "用 AI 做一个小游戏", description: strip(third.slice(third.indexOf("## 任务描述"), third.indexOf("## 评分标准"))), code: "", choices: [] }],
    paper3Document: third.slice(third.indexOf("## 任务描述"), third.indexOf("## 评分标准")).trim()
  };
}

function section(text, start, end) { const from = text.indexOf(start); const to = end ? text.indexOf(end, from + start.length) : -1; return from < 0 ? "" : text.slice(from, to < 0 ? undefined : to); }
function parseQuestions(text, group) {
  const results = [];
  const regular = /\*\*(\d+)\.\*\*\s*([\s\S]*?)(?=\n\*\*\d+\.\*\*|\n### |\n## |\n# |$)/g;
  let match;
  while ((match = regular.exec(text))) {
    const raw = match[2].trim();
    const choices = [...raw.matchAll(/^- ([A-D])\.\s+(.+)$/gm)].map((item) => ({ key: item[1], text: strip(item[2]) }));
    const judgment = [...raw.matchAll(/^- (正确|错误)$/gm)].map((item) => ({ key: item[1], text: item[1] }));
    const code = (raw.match(/```(?:\w+)?\n([\s\S]*?)```/) || [])[1] || "";
    const description = raw.replace(/```[\s\S]*?```/g, "").replace(/^- [A-D]\. .+$/gm, "").replace(/^- (正确|错误)$/gm, "").trim();
    results.push({ id: `${group}-${match[1]}`, number: Number(match[1]), type: choices.length ? "选择题" : judgment.length ? "判断题" : "作答题", title: `第 ${match[1]} 题`, description: strip(description), code, choices: choices.length ? choices : judgment });
  }
  if (!results.length) {
    const titled = /### 题目 (\d+)[^\n]*\n([\s\S]*?)(?=\n### 题目 |\n## |\n# |$)/g;
    while ((match = titled.exec(text))) {
      const raw = match[2].trim();
      const choices = [...raw.matchAll(/^- ([A-D])\.\s+(.+)$/gm)].map((item) => ({ key: item[1], text: strip(item[2]) }));
      const code = (raw.match(/```(?:\w+)?\n([\s\S]*?)```/) || [])[1] || "";
      const description = raw.replace(/```[\s\S]*?```/g, "").replace(/^- [A-D]\. .+$/gm, "").trim();
      results.push({ id: `${group}-${match[1]}`, number: Number(match[1]), type: choices.length ? "选择题" : "作答题", title: `第 ${match[1]} 题`, description: strip(description), code, choices });
    }
  }
  return results;
}
function strip(text) { return String(text).replace(/\*\*/g, "").replace(/`/g, "").replace(/\n{3,}/g, "\n\n").trim(); }
function parseAnswerKey(markdown) {
  const first = markdown.slice(markdown.indexOf("## 第一卷答案"), markdown.indexOf("## 第二卷答案"));
  const second = markdown.slice(markdown.indexOf("## 第二卷答案"), markdown.indexOf("## 第三卷评分标准"));
  const key = {};
  for (const match of first.matchAll(/\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|/g)) {
    const number = Number(match[1]); const answer = match[2].replaceAll("*", "").trim();
    const group = number <= 20 ? "hardware" : number <= 40 ? "software" : number <= 60 ? "ai" : "c";
    if (/^[A-D]$/.test(answer) || answer === "正确" || answer === "错误") key[`${group}-${number}`] = answer;
  }
  for (const match of second.matchAll(/\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|/g)) {
    const answer = match[2].replaceAll("*", "").trim(); if (/^[A-D]$/.test(answer)) key[`p2-${match[1]}`] = answer;
  }
  return key;
}

module.exports = { openQuestionBank };
