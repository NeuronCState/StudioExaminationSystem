let bank = null;
let studentId = localStorage.getItem("exam.studentId") || "";
let studentToken = localStorage.getItem("exam.studentToken") || "";
let studentName = localStorage.getItem("exam.studentName") || "";
let answers = loadJson("exam.answers", {});
let phase = normalizePhase(localStorage.getItem("exam.phase"));
let activeModule = normalizeModule(localStorage.getItem("exam.activeModule"));
let questionIndex = normalizeQuestionIndex(
  localStorage.getItem("exam.questionIndex"),
);
let studentStatus = "";
let examStarted = false,
  socket,
  pingTimer,
  statePollTimer,
  reconnectTimer,
  reconnectAttempts = 0,
  autosaveTimer,
  isSwitching = false,
  selectedFiles = [],
  lastProctorEventAt = Object.create(null);

const $ = (selector) => document.querySelector(selector);
const panels = [
  "#loginPanel",
  "#waitingPanel",
  "#paperOnePanel",
  "#instructionPanel",
  "#questionPanel",
  "#submittedPanel",
];
const moduleInfo = {
  hardware: ["01", "硬件开发"],
  software: ["02", "软件开发"],
  ai: ["03", "人工智能"],
  c: ["04", "C语言测试"],
};

$("#loginForm").addEventListener("submit", register);
$("#submitPaperOne").addEventListener("click", () => advanceToPaper(2));
$("#startPaperBtn").addEventListener("click", startPaper);
$("#backToModules").addEventListener("click", () => {
  saveAnswers();
  show("#paperOnePanel");
  renderPaperOne();
});
$("#prevBtn").addEventListener("click", () => move(-1));
$("#nextBtn").addEventListener("click", () => move(1));
document.addEventListener(
  "click",
  (event) => {
    const choice = event.target.closest(".choice-option");
    if (!choice) return;
    const list = currentList();
    const question = list[questionIndex];
    // 只有点击前本题没有答案时才自动进入下一题；已有答案的题目允许修改后停留。
    if (
      question &&
      !hasAnswer(question.id) &&
      questionIndex < list.length - 1
    ) {
      setTimeout(() => move(1), 120);
    }
  },
  true,
);
$("#headerSubmit").addEventListener("click", submitCurrentPaper);

// Clipboard policy deliberately blocks copying/cutting only. Paste remains
// untouched so candidates can still paste permitted material into answers.
document.addEventListener("copy", blockCopy);
document.addEventListener("cut", blockCopy);
document.addEventListener("contextmenu", (event) => {
  event.preventDefault();
});
document.addEventListener("keydown", (event) => {
  const key = String(event.key || "").toLowerCase();
  if ((event.ctrlKey || event.metaKey) && (key === "c" || key === "x")) {
    event.preventDefault();
    reportProctorEvent("copy_blocked");
  }
  // PrintScreen is observable in several Windows/Linux browsers. macOS and
  // operating-system capture tools are intentionally not claimed as detected.
  if (key === "printscreen" || event.code === "PrintScreen") {
    reportProctorEvent("screen_capture_key");
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") reportProctorEvent("page_hidden");
});
window.addEventListener("blur", () => reportProctorEvent("window_blurred"));

function blockCopy(event) {
  event.preventDefault();
  reportProctorEvent("copy_blocked");
}

function reportProctorEvent(event) {
  if (!studentId || studentStatus === "submitted") return;
  const now = Date.now();
  if (now - Number(lastProctorEventAt[event] || 0) < 750) return;
  lastProctorEventAt[event] = now;
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "proctor_event", event }));
  }
}

if (studentId && studentToken) initialize();
else {
  if (studentId) clearLocalExam();
  else render();
}

async function initialize() {
  await hydrate();
  if (studentId) {
    connectEvents();
    startPing();
  }
}

async function register(event) {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  const res = await fetch("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(form),
  }).catch(() => null);
  if (!res) return toast("无法连接监考端，请检查网络后重试");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return toast(data.error || "登记失败，请检查姓名和联系电话");
  studentId = data.studentId;
  studentToken = data.studentToken;
  studentName = form.nickname;
  studentStatus = data.student?.status || "";
  examStarted = Boolean(data.exam?.started);
  localStorage.setItem("exam.studentId", studentId);
  localStorage.setItem("exam.studentToken", studentToken);
  localStorage.setItem("exam.studentName", studentName);
  localStorage.setItem("exam.sessionId", data.exam?.sessionId || "");
  connectEvents();
  startPing();
  await hydrate();
}
async function hydrate() {
  try {
    const stateResponse = await fetch("/api/exam/state", { cache: "no-store" });
    if (stateResponse.ok) {
      const state = await stateResponse.json();
      const currentSessionId = state.exam?.sessionId || "";
      const savedSessionId = localStorage.getItem("exam.sessionId") || "";
      if (
        studentId &&
        (!savedSessionId || currentSessionId !== savedSessionId)
      ) {
        clearLocalExam();
        return;
      }
      examStarted = Boolean(state.exam?.started);
      if (currentSessionId)
        localStorage.setItem("exam.sessionId", currentSessionId);
    }
    const questions = await fetch("/api/question-bank", { cache: "no-store" });
    if (questions.ok) {
      const data = await questions.json();
      bank = data.bank || null;
      filterAnswersToBank();
    }
  } catch {
    toast("监考端连接不稳定，正在自动重试");
  } finally {
    render();
  }
}
async function ensureBank() {
  if (bank) return true;
  const res = await fetch("/api/question-bank").catch(() => null);
  if (!res) return false;
  if (!res.ok) return false;
  const data = await res.json();
  bank = data.bank || null;
  return Boolean(bank);
}
function render() {
  renderStepper();
  if (!studentId) return show("#loginPanel");
  if (!examStarted) {
    $("#studentNameView").textContent = studentName || "考生";
    return show("#waitingPanel");
  }
  if (!bank) return;
  if (
    studentStatus === "submitted" ||
    (!studentStatus && localStorage.getItem("exam.submittedAt"))
  )
    return show("#submittedPanel");
  if (phase === 1) {
    show("#paperOnePanel");
    renderPaperOne();
  } else if (phase === 2 || phase === 3) openInstruction(phase);
}
function show(id) {
  panels.forEach((panel) => $(panel).classList.toggle("hidden", panel !== id));
  document.body.classList.toggle("question-mode", id === "#questionPanel");
}
function renderStepper() {
  const names = ["第一卷", "第二卷", "第三卷"];
  $("#paperStepper").innerHTML = names
    .map(
      (name, i) =>
        `<span class="paper-step ${i + 1 === phase ? "active" : ""}"><i>${i + 1}</i>${name}</span>`,
    )
    .join("");
}
function renderPaperOne() {
  const grid = $("#moduleGrid");
  grid.innerHTML = Object.entries(moduleInfo)
    .map(([key, [number, name]]) => {
      const list = bank.paper1[key] || [];
      const done = list.filter((q) => hasAnswer(q.id)).length;
      return `<button class="module-tile" data-module="${key}" type="button"><span class="tile-number">${number}</span><strong>${name}</strong><div class="tile-bottom"><span class="tile-progress">${done}/${list.length} 题<div class="mini-track"><i style="width:${list.length ? (done / list.length) * 100 : 0}%"></i></div></span><span class="tile-enter">→</span></div></button>`;
    })
    .join("");
  grid.querySelectorAll("button").forEach((button) =>
    button.addEventListener("click", () => {
      activeModule = button.dataset.module;
      questionIndex = 0;
      localStorage.setItem("exam.activeModule", activeModule);
      openQuestions();
    }),
  );
  const all = Object.values(bank.paper1 || {}).flat();
  const done = all.filter((q) => hasAnswer(q.id)).length;
  $("#paperOneProgress").innerHTML =
    `<span>总进度 ${done}/${all.length} 题</span><div class="mini-track"><i style="width:${all.length ? (done / all.length) * 100 : 0}%"></i></div>`;
}
function openInstruction(nextPhase) {
  phase = nextPhase;
  localStorage.setItem("exam.phase", phase);
  renderStepper();
  show("#instructionPanel");
  const isTwo = phase === 2;
  $("#instructionNumber").textContent = isTwo ? "02" : "03";
  $("#instructionKicker").textContent = isTwo
    ? "第二卷 · 陌生代码推理"
    : "第三卷 · 用 AI 做一个小游戏";
  $("#instructionTitle").textContent = isTwo
    ? "先看要求，\n再开始推理。"
    : "把一个模糊想法，\n推到能玩。";
  $("#instructionBody").textContent = isTwo
    ? "本卷共 20 题。语言不限，关键是看懂逻辑、推出结果。"
    : "切换成自己的网络，使用自己的 AI 工具，把一个模糊的小游戏想法推到能玩。完成后提交 HTML 单文件和 AI 对话分享链接。";
  const rules = isTwo
    ? [
        "共 18 道选择题、2 道填空题",
        "每题 5 分；可随时保存进度",
        "右上角可随时提交本卷",
      ]
    : [
        "切换成自己的网络，使用自己的 AI 工具",
        "提交 HTML 单文件和 AI 对话分享链接",
        "右上角可随时提交本卷",
      ];
  $("#instructionRules").innerHTML = rules
    .map((rule) => `<div>${rule}</div>`)
    .join("");
}
async function startPaper() {
  if (!(await ensureBank())) return toast("题库加载失败");
  questionIndex = 0;
  localStorage.setItem("exam.questionIndex", "0");
  openQuestions();
}
function currentList() {
  if (phase === 1) return bank?.paper1?.[activeModule] || [];
  return phase === 2 ? bank?.paper2 || [] : bank?.paper3 || [];
}
function openQuestions() {
  const list = currentList();
  if (!list.length) return toast("此部分暂无题目");
  questionIndex = Math.max(0, Math.min(questionIndex, list.length - 1));
  show("#questionPanel");
  $("#questionPanel").classList.toggle("paper-two-layout", phase >= 2);
  $("#questionPanel").classList.toggle("paper-three-layout", phase === 3);
  renderQuestion();
  if (phase === 3) renderMarkdownDescription();
}
function renderQuestion() {
  const list = currentList(),
    q = list[questionIndex];
  renderStepper();
  $("#backToModules").classList.toggle("hidden", phase !== 1);
  $("#questionPaperLabel").textContent =
    phase === 1
      ? `第一卷 · ${moduleInfo[activeModule]?.[1] || "答题"}`
      : phase === 2
        ? "第二卷 · 代码推理"
        : "第三卷 · 开放题";
  $("#questionCounter").textContent =
    `${String(questionIndex + 1).padStart(2, "0")} / ${String(list.length).padStart(2, "0")}`;
  $("#questionType").textContent = q.type;
  $("#questionTitle").textContent = q.title;
  $("#questionDescription").textContent = q.description || "";
  const code = $("#questionCode");
  code.classList.toggle("hidden", !q.code);
  code.querySelector("code").textContent = q.code || "";
  $("#questionProgress").innerHTML = list
    .map(
      (item, i) =>
        `<button class="progress-segment ${i === questionIndex ? "current" : ""} ${hasAnswer(item.id) ? "answered" : ""}" type="button" aria-label="切换到第 ${i + 1} 题">${i + 1}</button>`,
    )
    .join("");
  $("#questionProgress")
    .querySelectorAll("button")
    .forEach((button, i) =>
      button.addEventListener("click", () => switchQuestion(i)),
    );
  $("#questionDots").innerHTML = list
    .map(
      (item, i) =>
        `<i class="question-dot ${i === questionIndex ? "current" : ""} ${hasAnswer(item.id) ? "answered" : ""}></i>`,
    )
    .join("");
  const mount = $("#answerMount");
  if (q.choices?.length) {
    mount.innerHTML = `<div class="choice-list">${q.choices.map((choice) => `<button type="button" class="choice-option ${answers[q.id] === choice.key ? "selected" : ""}" data-value="${escapeHtml(choice.key)}"><span class="choice-key">${escapeHtml(choice.key)}</span><span>${escapeHtml(choice.text)}</span></button>`).join("")}</div>`;
    mount.querySelectorAll("button").forEach((button) =>
      button.addEventListener("click", () => {
        answers[q.id] = button.dataset.value;
        persist();
        renderQuestion();
        scheduleSave();
      }),
    );
  } else {
    mount.innerHTML = `${phase === 3 ? '<label class="file-upload">提交 HTML 单文件<input id="htmlFile" type="file" accept=".html,text/html"></label>' : ""}<textarea id="textAnswer" class="answer-textarea" maxlength="100000" placeholder="在这里作答…">${escapeHtml(answers[q.id] || "")}</textarea>`;
    $("#textAnswer").addEventListener("input", (e) => {
      answers[q.id] = e.target.value;
      persist();
      scheduleSave();
    });
    if (phase === 3) {
      $("#htmlFile").addEventListener("change", handleHtmlFile);
    }
  }
  $("#prevBtn").disabled = questionIndex === 0;
  $("#nextBtn").classList.toggle("hidden", questionIndex === list.length - 1);
  $("#headerSubmit").classList.toggle("hidden", phase === 1);
  $("#headerSubmit").textContent = phase === 3 ? "提交全部答卷" : "提交本卷";
}
function move(step) {
  switchQuestion(
    Math.max(0, Math.min(questionIndex + step, currentList().length - 1)),
  );
}
function switchQuestion(nextIndex) {
  if (isSwitching || nextIndex === questionIndex) return;
  isSwitching = true;
  const direction = nextIndex > questionIndex ? "forward" : "backward";
  const sheet = $("#questionSheet");
  const outgoingClass = `slide-out-${direction}`;
  const incomingClass = `slide-in-${direction}`;
  sheet.classList.add(outgoingClass);
  setTimeout(() => {
    questionIndex = nextIndex;
    localStorage.setItem("exam.questionIndex", questionIndex);
    sheet.classList.remove(outgoingClass);
    renderQuestion();
    const nextSheet = $("#questionSheet");
    nextSheet.classList.add(incomingClass);
    requestAnimationFrame(() => nextSheet.classList.add("is-moving"));
    setTimeout(() => {
      nextSheet.classList.remove(incomingClass, "is-moving");
      isSwitching = false;
    }, 280);
    saveAnswers();
  }, 180);
}
function advanceToPaper(nextPhase) {
  openInstruction(nextPhase);
  saveAnswers();
}
function submitCurrentPaper() {
  const label = phase === 1 ? "第一卷" : phase === 2 ? "第二卷" : "全部答卷";
  if (!confirm(`确认提交${label}？`)) return;
  if (phase < 3) advanceToPaper(phase + 1);
  else submitAll();
}
async function submitAll() {
  await saveAnswers();
  if (!socket || socket.readyState !== WebSocket.OPEN)
    return toast("连接中断，暂时无法提交");
  socket.send(
    JSON.stringify({
      type: "submit",
      answers,
      openQuestion: { phase, activeModule, questionIndex },
      files: selectedFiles,
    }),
  );
}
function scheduleSave() {
  clearTimeout(autosaveTimer);
  $("#saveStatus").textContent = "正在保存";
  autosaveTimer = setTimeout(saveAnswers, 700);
}
async function saveAnswers() {
  if (!studentId || !examStarted) return;
  persist();
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    $("#saveStatus").textContent = "连接中，等待保存";
    return;
  }
  socket.send(
    JSON.stringify({
      type: "save",
      answers,
      openQuestion: { phase, activeModule, questionIndex },
    }),
  );
  $("#saveStatus").textContent = "正在保存";
}
function connectEvents() {
  if (!studentId || !studentToken) return;
  clearTimeout(reconnectTimer);
  const protocol = location.protocol === "https:" ? "wss" : "ws",
    current = new WebSocket(
      `${protocol}://${location.host}/ws/student?studentId=${encodeURIComponent(studentId)}&token=${encodeURIComponent(studentToken)}`,
    );
  socket = current;
  current.addEventListener("open", () => {
    reconnectAttempts = 0;
    badge("在线");
  });
  current.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "connected")
      syncStudentState(message.student, message.exam);
    if (message.type === "saved")
      $("#saveStatus").textContent =
        `已保存 ${new Date(message.savedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`;
    if (message.type === "submitted") {
      studentStatus = "submitted";
      localStorage.setItem("exam.submittedAt", message.submittedAt);
      show("#submittedPanel");
      toast("答卷已上传至监考端");
    }
    if (message.type === "error") toast(message.message || "操作失败");
    if (message.type === "reset") {
      if (message.exam?.sessionId)
        localStorage.setItem("exam.sessionId", message.exam.sessionId);
      clearLocalExam();
    }
    if (message.type === "exam_state") {
      const started = Boolean(message.exam?.started);
      if (started !== examStarted) {
        examStarted = started;
        hydrate();
      }
    }
  });
  current.addEventListener("close", (event) => {
    if (socket !== current) return;
    badge("连接中断");
    if (event.code === 1008) return clearLocalExam();
    if (studentId) {
      const delay =
        Math.min(10000, 800 * 2 ** Math.min(reconnectAttempts++, 4)) +
        Math.random() * 400;
      reconnectTimer = setTimeout(connectEvents, delay);
    }
  });
  current.addEventListener("error", () => badge("连接中断"));
}
function startPing() {
  clearInterval(pingTimer);
  clearInterval(statePollTimer);
  pingTimer = setInterval(() => {
    if (socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify({ type: "ping" }));
    else badge("连接中断");
  }, 5000);
  statePollTimer = setInterval(pollExamState, 4000);
}
async function pollExamState() {
  if (!studentId) return;
  try {
    const res = await fetch("/api/exam/state", { cache: "no-store" });
    if (!res.ok) return;
    const { exam } = await res.json();
    const savedSessionId = localStorage.getItem("exam.sessionId") || "";
    if (
      savedSessionId &&
      exam?.sessionId &&
      savedSessionId !== exam.sessionId
    ) {
      clearLocalExam();
      return;
    }
    const started = Boolean(exam?.started);
    if (started !== examStarted) {
      examStarted = started;
      await hydrate();
    }
  } catch {}
}
function handleHtmlFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  if (!/\.html?$/i.test(file.name)) return toast("只允许提交 HTML 文件");
  if (file.size > 10 * 1024 * 1024) return toast("HTML 文件不能超过 10 MB");
  const reader = new FileReader();
  reader.onload = () => {
    selectedFiles = [
      {
        name: file.name,
        type: file.type || "text/html",
        data: String(reader.result).split(",")[1] || "",
      },
    ];
    toast("HTML 文件已准备提交");
  };
  reader.onerror = () => toast("HTML 文件读取失败，请重新选择");
  reader.readAsDataURL(file);
}
function renderMarkdownDescription() {
  const el = $("#questionDescription");
  if (!el || phase !== 3) return;
  el.innerHTML = markdownToHtml(currentList()[questionIndex].description || "");
}
function markdownToHtml(text) {
  const lines = escapeHtml(text).split("\n"),
    html = [];
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) {
      html.push(`<p>${paragraph.join("<br>")}</p>`);
      paragraph = [];
    }
  };
  for (const line of lines) {
    if (/^---+$/.test(line.trim())) {
      flush();
      continue;
    }
    if (/^### /.test(line)) {
      flush();
      html.push(`<h4>${line.slice(4)}</h4>`);
    } else if (/^##? /.test(line)) {
      flush();
      html.push(`<h3>${line.replace(/^##? /, "")}</h3>`);
    } else if (/^\d+\. /.test(line)) {
      if (!html.length || html[html.length - 1].startsWith("<ol>"))
        html.push("<ol>");
      html[html.length - 1] += `<li>${line.replace(/^\d+\. /, "")}</li>`;
    } else if (!line.trim()) {
      flush();
    } else {
      paragraph.push(line);
    }
  }
  flush();
  if (html[html.length - 1]?.startsWith("<ol>"))
    html[html.length - 1] += "</ol>";
  return html
    .join("")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`(.+?)`/g, "<code>$1</code>");
}
function badge(text) {
  const el = $("#connectionBadge");
  el.textContent = text;
  el.classList.toggle("online", text === "在线");
}
function clearLocalExam() {
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  clearInterval(statePollTimer);
  const current = socket;
  socket = null;
  if (current) current.close();
  studentId = "";
  studentToken = "";
  studentName = "";
  answers = {};
  phase = 1;
  activeModule = "hardware";
  questionIndex = 0;
  examStarted = false;
  studentStatus = "";
  selectedFiles = [];
  [
    "exam.studentId",
    "exam.studentToken",
    "exam.studentName",
    "exam.sessionId",
    "exam.answers",
    "exam.submittedAt",
    "exam.phase",
    "exam.activeModule",
    "exam.questionIndex",
  ].forEach((key) => localStorage.removeItem(key));
  render();
}
function persist() {
  localStorage.setItem("exam.answers", JSON.stringify(answers));
}
function syncStudentState(student, exam) {
  if (student?.status) {
    studentStatus = student.status;
    if (student.status === "submitted") {
      localStorage.setItem(
        "exam.submittedAt",
        student.submittedAt || new Date().toISOString(),
      );
    } else {
      localStorage.removeItem("exam.submittedAt");
    }
  }
  if (exam) examStarted = Boolean(exam.started);
  render();
}
function filterAnswersToBank() {
  if (!bank) return;
  const ids = new Set([
    ...Object.values(bank.paper1 || {}).flatMap((list) =>
      list.map((question) => question.id),
    ),
    ...(bank.paper2 || []).map((question) => question.id),
    ...(bank.paper3 || []).map((question) => question.id),
  ]);
  let changed = false;
  for (const id of Object.keys(answers)) {
    if (!ids.has(id)) {
      delete answers[id];
      changed = true;
    }
  }
  if (changed) persist();
}
function normalizePhase(value) {
  const number = Number.parseInt(value, 10);
  return number >= 1 && number <= 3 ? number : 1;
}
function normalizeModule(value) {
  return ["hardware", "software", "ai", "c"].includes(value)
    ? value
    : "hardware";
}
function normalizeQuestionIndex(value) {
  const number = Number.parseInt(value, 10);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}
function hasAnswer(id) {
  return Boolean(String(answers[id] || "").trim());
}
function loadJson(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2400);
}
function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[c],
  );
}
