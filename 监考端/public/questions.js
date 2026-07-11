let questions = [],
  selectedId = null,
  selectedPaper = 1,
  selectedModule = "hardware",
  statusFilter = "all",
  query = "",
  creating = false;
const $ = (selector) => document.querySelector(selector);
const token = sessionStorage.getItem("adminToken");
if (!token) location.replace("/admin");
function apiFetch(url, options = {}) {
  options.headers = {
    ...(options.headers || {}),
    Authorization: `Bearer ${token || ""}`,
  };
  return fetch(url, options);
}

async function load() {
  const response = await apiFetch("/api/admin/question-bank", {
    cache: "no-store",
  }).catch(() => null);
  if (!response) return setSaveState("无法连接监考端", true);
  if (response.status === 401) {
    sessionStorage.removeItem("adminToken");
    location.replace("/admin");
    return;
  }
  if (!response.ok) return setSaveState("题库读取失败", true);
  const payload = await response.json();
  questions = payload.bank.questions || [];
  updateCounts();
  renderNavigation();
  renderList();
  renderEditor();
}
function visibleQuestions() {
  return questions
    .filter(
      (question) =>
        question.paper === selectedPaper &&
        (selectedPaper !== 1 || question.module === selectedModule),
    )
    .filter(
      (question) => statusFilter === "all" || question.status === statusFilter,
    )
    .filter(
      (question) =>
        !query ||
        `${question.id} ${question.title} ${question.description}`
          .toLowerCase()
          .includes(query),
    );
}
function updateCounts() {
  const count = (paper, module) =>
    questions.filter(
      (question) =>
        question.paper === paper && (!module || question.module === module),
    ).length;
  $("#paperOneCount").textContent = count(1);
  $("#paperTwoCount").textContent = count(2);
  $("#paperThreeCount").textContent = count(3);
  ["hardware", "software", "ai", "c"].forEach(
    (module) => ($(`#${module}Count`).textContent = count(1, module)),
  );
}
function renderNavigation() {
  document
    .querySelectorAll(".paper-button")
    .forEach((button) =>
      button.classList.toggle(
        "active",
        Number(button.dataset.paper) === selectedPaper,
      ),
    );
  document
    .querySelectorAll(".module-button")
    .forEach((button) =>
      button.classList.toggle(
        "active",
        selectedPaper === 1 && button.dataset.module === selectedModule,
      ),
    );
  const names = {
    hardware: "硬件开发",
    software: "软件开发",
    ai: "人工智能",
    c: "C 语言基础",
  };
  $("#listEyebrow").textContent =
    selectedPaper === 1
      ? `第一套 · ${names[selectedModule]}`
      : selectedPaper === 2
        ? "第二套 · 代码推理"
        : "第三套 · 开放题";
}
function renderList() {
  const current = visibleQuestions();
  $("#listCount").textContent = `${current.length} 题`;
  $("#questionList").innerHTML =
    current
      .map(
        (question) =>
          `<button class="question ${question.id === selectedId ? "selected" : ""}" data-id="${escapeHtml(question.id)}" type="button"><div class="question-meta"><span>${escapeHtml(question.type)}</span><span class="badge ${question.status}">${label(question.status)}</span></div><strong>${escapeHtml(question.description || question.title)}</strong><small>${escapeHtml(question.id)} · ${question.points} 分</small></button>`,
      )
      .join("") || '<p class="empty-list">此部分暂无符合条件的题目</p>';
  document.querySelectorAll(".question").forEach((button) =>
    button.addEventListener("click", () => {
      creating = false;
      selectedId = button.dataset.id;
      renderList();
      renderEditor();
    }),
  );
}
function selectedQuestion() {
  return questions.find((question) => question.id === selectedId);
}
function renderEditor() {
  const question = selectedQuestion();
  const hasQuestion = Boolean(question || creating);
  $("#empty").hidden = hasQuestion;
  $("#fields").hidden = !hasQuestion;
  if (!hasQuestion) {
    setSaveState("未选择题目");
    return;
  }
  const draft = question || newDraft();
  $("#type").value = draft.type;
  $("#description").value = draft.description || "";
  $("#code").value = draft.code || "";
  $("#points").value = draft.points;
  $("#status").value = draft.status;
  $("#questionId").textContent = draft.id || "新建草稿";
  $("#revision").textContent = question
    ? `修订版 ${question.revision}`
    : "保存后加入题库";
  const options = draft.choices?.length
    ? draft.choices
    : [
        { key: "A", text: "" },
        { key: "B", text: "" },
        { key: "C", text: "" },
        { key: "D", text: "" },
      ];
  $("#options").innerHTML = options
    .map(
      (option, index) =>
        `<div class="option"><input data-key="${index}" value="${escapeAttr(option.key)}" aria-label="选项键"><input data-text="${index}" value="${escapeAttr(option.text)}" aria-label="选项内容"></div>`,
    )
    .join("");
  const answer = draft.answer || "";
  $("#answer").value = answer;
  $("#answerChoices").innerHTML = options
    .filter((option) => option.key && option.text)
    .map(
      (option) =>
        `<button class="answer-choice ${option.key === answer ? "selected" : ""}" data-answer="${escapeAttr(option.key)}" type="button">${escapeHtml(option.key)}</button>`,
    )
    .join("");
  document.querySelectorAll(".answer-choice").forEach((button) =>
    button.addEventListener("click", () => {
      $("#answer").value = button.dataset.answer;
      document
        .querySelectorAll(".answer-choice")
        .forEach((item) => item.classList.toggle("selected", item === button));
    }),
  );
  setSaveState(creating ? "新建草稿" : "已加载");
}
function newDraft() {
  return {
    id: "",
    type: selectedPaper === 3 ? "实践任务" : "选择题",
    description: "",
    code: "",
    points: selectedPaper === 2 ? 5 : 1,
    status: "draft",
    answer: "",
    choices:
      selectedPaper === 3
        ? []
        : [
            { key: "A", text: "" },
            { key: "B", text: "" },
            { key: "C", text: "" },
            { key: "D", text: "" },
          ],
  };
}
function values() {
  const choices = [...document.querySelectorAll("#options [data-key]")]
    .map((field) => ({
      key: field.value.trim(),
      text: document
        .querySelector(`#options [data-text=\"${field.dataset.key}\"]`)
        .value.trim(),
    }))
    .filter((option) => option.key || option.text);
  return {
    type: $("#type").value.trim(),
    description: $("#description").value.trim(),
    title: $("#description").value.trim().slice(0, 80) || "未命名题目",
    code: $("#code").value,
    points: Number($("#points").value),
    status: $("#status").value,
    answer: $("#answer").value.trim() || null,
    choices,
  };
}
function createPayload() {
  const number =
    Math.max(
      0,
      ...questions
        .filter(
          (question) =>
            question.paper === selectedPaper &&
            (selectedPaper !== 1 || question.module === selectedModule),
        )
        .map((question) => question.number),
    ) + 1;
  const prefix =
    selectedPaper === 1 ? selectedModule : selectedPaper === 2 ? "p2" : "p3";
  return {
    ...values(),
    id: `${prefix}-${number}`,
    paper: selectedPaper,
    module:
      selectedPaper === 1
        ? selectedModule
        : selectedPaper === 2
          ? "code"
          : "open",
    number,
    type: $("#type").value,
  };
}
$("#editor").addEventListener("submit", async (event) => {
  event.preventDefault();
  const existing = selectedQuestion();
  if (!$("#answer").value.trim()) {
    setSaveState("请先填写正确答案或参考答案，答案不能为空", true);
    $("#answer").focus();
    return;
  }
  setSaveState("正在保存…");
  const request = creating
    ? { url: "/api/admin/questions", method: "POST", body: createPayload() }
    : {
        url: `/api/admin/questions/${encodeURIComponent(existing.id)}`,
        method: "PATCH",
        body: { ...values(), revision: existing.revision },
      };
  const response = await apiFetch(request.url, {
    method: request.method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request.body),
  }).catch(() => null);
  if (!response) return setSaveState("无法连接监考端，保存失败", true);
  if (response.status === 401) {
    sessionStorage.removeItem("adminToken");
    location.replace("/admin");
    return;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok)
    return setSaveState(payload.error?.message || "保存失败", true);
  selectedId = payload.data.id;
  creating = false;
  setSaveState("已保存");
  await load();
});
$("#createQuestion").addEventListener("click", () => {
  creating = true;
  selectedId = null;
  renderList();
  renderEditor();
  $("#description").focus();
});
if (window.parent !== window)
  document.querySelectorAll('a[href="/admin"]').forEach((link) =>
    link.addEventListener("click", (event) => {
      event.preventDefault();
      window.parent.postMessage(
        { type: "question-manager-close" },
        location.origin,
      );
    }),
  );
$("#search").addEventListener("input", (event) => {
  query = event.target.value.trim().toLowerCase();
  renderList();
});
document.querySelectorAll(".filter").forEach((button) =>
  button.addEventListener("click", () => {
    statusFilter = button.dataset.status;
    document
      .querySelectorAll(".filter")
      .forEach((item) => item.classList.toggle("active", item === button));
    renderList();
  }),
);
document.querySelectorAll(".paper-button").forEach((button) =>
  button.addEventListener("click", () => {
    selectedPaper = Number(button.dataset.paper);
    selectedModule = selectedPaper === 1 ? "hardware" : "";
    creating = false;
    selectedId = null;
    renderNavigation();
    renderList();
    renderEditor();
  }),
);
document.querySelectorAll(".module-button").forEach((button) =>
  button.addEventListener("click", () => {
    selectedPaper = 1;
    selectedModule = button.dataset.module;
    creating = false;
    selectedId = null;
    renderNavigation();
    renderList();
    renderEditor();
  }),
);
function label(status) {
  return { active: "启用", draft: "草稿", retired: "停用" }[status] || status;
}
function setSaveState(message, error = false) {
  const element = $("#saveState");
  element.textContent = message;
  element.style.color = error ? "#a13e3e" : "";
}
function escapeHtml(value) {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}
function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, "&quot;");
}
if (token) load();
