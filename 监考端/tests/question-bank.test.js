const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openQuestionBank } = require("../question-bank");

test("question bank validates mutations and refreshes in-memory scoring rules", () => {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "studio-exam-question-bank-"),
  );
  const bank = openQuestionBank({
    dataDir: tempRoot,
  });

  try {
    const initial = bank.getPublicBank();
    const initialQuestions = [
      ...Object.values(initial.paper1).flat(),
      ...initial.paper2,
      ...initial.paper3,
    ];
    assert.equal(initialQuestions.length, 111);
    assert.equal("answer" in initialQuestions[0], false);
    const initialAdminQuestions = bank.getAdminBank().questions;
    assert.equal(
      initialAdminQuestions.filter((question) => !question.answer).length,
      0,
    );
    const convertedCQuestions = initialAdminQuestions.filter((question) => {
      const match = /^c-(\d+)$/.exec(question.id);
      const number = Number(match?.[1]);
      return number >= 79 && number <= 90;
    });
    assert.equal(convertedCQuestions.length, 12);
    for (const question of convertedCQuestions) {
      assert.match(question.type, /选择|判断/);
      assert.ok(question.choices.length >= 2);
      assert.ok(
        question.choices.some((choice) => choice.key === question.answer),
      );
    }
    const completeAnswers = Object.fromEntries(
      initialAdminQuestions
        .filter((question) => question.answer !== null)
        .map((question) => [question.id, question.answer]),
    );
    assert.deepEqual(bank.calculateScoreBreakdown(completeAnswers), {
      paperOneRawScore: 90,
      paperOneBaseScore: 20,
      paperOneBonusScore: 40,
      paperTwoScore: 100,
      objectiveBaseScore: 120,
      objectiveScore: 160,
    });

    assert.throws(
      () =>
        bank.createQuestion({
          id: "invalid-module-1",
          paper: 1,
          module: "unknown",
          number: 999,
          title: "invalid",
          status: "draft",
        }),
      (error) =>
        error.code === "VALIDATION_ERROR" && /模块/.test(error.message),
    );
    assert.throws(
      () =>
        bank.createQuestion({
          id: "hardware-no-answer",
          paper: 1,
          module: "hardware",
          number: 999,
          title: "missing answer",
          status: "draft",
          choices: [
            { key: "A", text: "A" },
            { key: "B", text: "B" },
          ],
        }),
      (error) =>
        error.code === "VALIDATION_ERROR" && /正确答案/.test(error.message),
    );

    const created = bank.createQuestion({
      id: "hardware-extra",
      paper: 1,
      module: "hardware",
      number: 999,
      type: "选择题",
      title: "cache refresh",
      description: "cache refresh",
      points: 7,
      status: "active",
      answer: "B",
      choices: [
        { key: "A", text: "A" },
        { key: "B", text: "B" },
      ],
    });
    assert.equal(bank.calculateScore({ "hardware-extra": "B" }), 7);
    assert.equal(
      bank
        .getPublicBank()
        .paper1.hardware.some((question) => question.id === "hardware-extra"),
      true,
    );

    assert.throws(
      () =>
        bank.updateQuestion("hardware-extra", {
          revision: created.revision,
          answer: "C",
        }),
      (error) =>
        error.code === "VALIDATION_ERROR" && /不在选项中/.test(error.message),
    );

    const updated = bank.updateQuestion("hardware-extra", {
      revision: created.revision,
      type: "自定义选择题",
      description: "updated",
    });
    assert.equal(updated.type, "自定义选择题");
    assert.throws(
      () =>
        bank.updateQuestion("hardware-extra", {
          revision: created.revision,
          status: "retired",
        }),
      (error) => error.code === "REVISION_CONFLICT",
    );

    bank.updateQuestion("hardware-extra", {
      revision: updated.revision,
      status: "retired",
    });
    assert.equal(bank.calculateScore({ "hardware-extra": "B" }), 0);
  } finally {
    bank.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
