const questions = [
  {
    id: "q1",
    type: "常识题",
    title: "硬件开发基础",
    description: "请简要说明 GPIO 是什么，它通常可以用来做什么。",
    answerType: "textarea",
    rows: 7
  },
  {
    id: "q2",
    type: "常识题",
    title: "软件开发基础",
    description: "前端、后端、数据库分别主要负责什么？",
    answerType: "textarea",
    rows: 7
  },
  {
    id: "q3",
    type: "推理题",
    title: "根据输出反推输入",
    description: "下面代码输出为 21，请填写 x 的值。",
    code: "int x = ?;\nint y = x * 2 + 5;\nprintf(\"%d\", y);",
    answerType: "input"
  },
  {
    id: "q4",
    type: "推理题",
    title: "阅读陌生伪代码",
    description: "写出 mystery(5) 的结果，并说明你的推理过程。",
    code: "fun mystery(n):\n  total = 0\n  for i from 1 to n:\n    if i % 2 == 1:\n      total = total + i\n  return total",
    answerType: "textarea",
    rows: 8
  },
  {
    id: "q5",
    type: "开放题",
    title: "AI 网页游戏",
    description: "先记录你准备让 AI 做什么游戏，以及你会如何描述需求。正式考题后续可以替换这里。",
    answerType: "textarea",
    rows: 10
  }
];

let studentId = localStorage.getItem("exam.studentId") || "";
let studentName = localStorage.getItem("exam.studentName") || "";
let eventSource = null;
let pingTimer = null;
let autosaveTimer = null;
let currentIndex = Number(localStorage.getItem("exam.currentIndex") || 0);
let answers = loadLocalAnswers();
let examStarted = false;

const loginPanel = document.querySelector("#loginPanel");
const waitingPanel = document.querySelector("#waitingPanel");
const submittedPanel = document.querySelector("#submittedPanel");
const loginForm = document.querySelector("#loginForm");
const examForm = document.querySelector("#examForm");
const connectionBadge = document.querySelector("#connectionBadge");
const saveStatus = document.querySelector("#saveStatus");
const saveBtn = document.querySelector("#saveBtn");
const prevBtn = document.querySelector("#prevBtn");
const nextBtn = document.querySelector("#nextBtn");
const submitBtn = document.querySelector("#submitBtn");
const questionCounter = document.querySelector("#questionCounter");
const questionType = document.querySelector("#questionType");
const questionTitle = document.querySelector("#questionTitle");
const questionDescription = document.querySelector("#questionDescription");
const questionCode = document.querySelector("#questionCode");
const answerMount = document.querySelector("#answerMount");
const progressBar = document.querySelector("#progressBar");
const progressText = document.querySelector("#progressText");
const studentNameView = document.querySelector("#studentNameView");
const waitStatus = document.querySelector("#waitStatus");

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = Object.fromEntries(new FormData(loginForm).entries());
  const response = await fetch("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(formData)
  });

  if (!response.ok) {
    alert("登记失败，请检查姓名和联系电话。");
    return;
  }

  const data = await response.json();
  studentId = data.studentId;
  studentName = formData.nickname;
  examStarted = Boolean(data.exam?.started);
  localStorage.setItem("exam.studentId", studentId);
  localStorage.setItem("exam.studentName", studentName);
  connectEvents();
  startPing();
  renderAppState();
});

saveBtn.addEventListener("click", () => saveAnswers());
prevBtn.addEventListener("click", () => moveQuestion(-1));
nextBtn.addEventListener("click", () => moveQuestion(1));

examForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  persistCurrentAnswer();
  if (!confirm("确认提交答卷？")) return;

  const response = await fetch("/api/student/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      studentId,
      answers,
      openQuestion: {},
      files: []
    })
  });

  if (!response.ok) {
    alert("提交失败，请联系监考老师。");
    return;
  }

  const data = await response.json();
  localStorage.setItem("exam.submittedAt", data.submittedAt);
  saveStatus.textContent = `已提交：${formatTime(data.submittedAt)}`;
  showOnly(submittedPanel);
});

examForm.addEventListener("input", () => {
  persistCurrentAnswer();
  saveStatus.textContent = "有未保存修改";
  scheduleAutosave();
});

if (studentId) {
  studentNameView.textContent = studentName || "考生";
  hydrateExamState();
  connectEvents();
  startPing();
} else {
  renderAppState();
}

async function hydrateExamState() {
  try {
    const response = await fetch("/api/exam/state");
    if (response.ok) {
      const data = await response.json();
      examStarted = Boolean(data.exam?.started);
    }
  } finally {
    renderAppState();
  }
}

function renderAppState() {
  if (!studentId) {
    showOnly(loginPanel);
    connectionBadge.textContent = "未登录";
    connectionBadge.className = "badge";
    return;
  }

  studentNameView.textContent = studentName || "考生";
  if (!examStarted) {
    showOnly(waitingPanel);
    waitStatus.textContent = "等待开考";
    return;
  }

  showOnly(examForm);
  renderQuestion();
  scheduleAutosave();
}

function renderQuestion() {
  currentIndex = Math.max(0, Math.min(currentIndex, questions.length - 1));
  localStorage.setItem("exam.currentIndex", String(currentIndex));
  const question = questions[currentIndex];
  const progress = Math.round(((currentIndex + 1) / questions.length) * 100);

  questionCounter.textContent = `第 ${currentIndex + 1} / ${questions.length} 题`;
  questionType.textContent = question.type;
  questionTitle.textContent = question.title;
  questionDescription.textContent = question.description;
  progressBar.style.width = `${progress}%`;
  progressText.textContent = `${progress}%`;

  if (question.code) {
    questionCode.classList.remove("hidden");
    questionCode.querySelector("code").textContent = question.code;
  } else {
    questionCode.classList.add("hidden");
    questionCode.querySelector("code").textContent = "";
  }

  if (question.answerType === "input") {
    answerMount.innerHTML = `<input id="currentAnswer" class="answer-control" placeholder="填写答案">`;
  } else {
    answerMount.innerHTML = `<textarea id="currentAnswer" class="answer-control" rows="${question.rows || 7}" placeholder="在这里作答"></textarea>`;
  }
  document.querySelector("#currentAnswer").value = answers[question.id] || "";

  prevBtn.disabled = currentIndex === 0;
  nextBtn.classList.toggle("hidden", currentIndex === questions.length - 1);
  submitBtn.classList.toggle("hidden", currentIndex !== questions.length - 1);
}

function moveQuestion(step) {
  persistCurrentAnswer();
  currentIndex += step;
  renderQuestion();
  saveAnswers();
}

function persistCurrentAnswer() {
  const question = questions[currentIndex];
  const control = document.querySelector("#currentAnswer");
  if (!question || !control) return;
  answers[question.id] = control.value;
  localStorage.setItem("exam.answers", JSON.stringify(answers));
}

function showOnly(panel) {
  loginPanel.classList.add("hidden");
  waitingPanel.classList.add("hidden");
  examForm.classList.add("hidden");
  submittedPanel.classList.add("hidden");
  panel.classList.remove("hidden");
}

function connectEvents() {
  if (!studentId) return;
  if (eventSource) eventSource.close();
  eventSource = new EventSource(`/api/student/events?studentId=${encodeURIComponent(studentId)}`);
  connectionBadge.textContent = "在线";
  connectionBadge.className = "badge ok";

  eventSource.onerror = () => {
    connectionBadge.textContent = "连接中断，正在重连";
    connectionBadge.className = "badge danger";
  };

  eventSource.addEventListener("student", () => {
    connectionBadge.textContent = "在线";
    connectionBadge.className = "badge ok";
  });

  eventSource.addEventListener("exam_state", (event) => {
    const data = JSON.parse(event.data);
    const nextStarted = Boolean(data.exam?.started);
    if (nextStarted !== examStarted) {
      examStarted = nextStarted;
      renderAppState();
    }
  });
}

function startPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(async () => {
    if (!studentId) return;
    try {
      const response = await fetch("/api/student/ping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ studentId })
      });
      if (response.status === 404) {
        resetLogin("登录已失效，请重新登记。");
      }
    } catch {
      connectionBadge.textContent = "连接中断，正在重连";
      connectionBadge.className = "badge danger";
    }
  }, 5000);
}

function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(saveAnswers, 2500);
}

async function saveAnswers() {
  if (!studentId || !examStarted) return;
  persistCurrentAnswer();
  try {
    const response = await fetch("/api/student/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        studentId,
        answers,
        openQuestion: {}
      })
    });
    if (response.status === 404) {
      resetLogin("登录已失效，请重新登记。");
      return;
    }
    if (!response.ok) throw new Error("save failed");
    const data = await response.json();
    saveStatus.textContent = `已保存：${formatTime(data.savedAt)}`;
  } catch {
    saveStatus.textContent = "保存失败，等待重试";
  }
}

function resetLogin(message) {
  localStorage.removeItem("exam.studentId");
  localStorage.removeItem("exam.studentName");
  localStorage.removeItem("exam.currentIndex");
  studentId = "";
  studentName = "";
  if (eventSource) eventSource.close();
  clearInterval(pingTimer);
  clearTimeout(autosaveTimer);
  renderAppState();
  if (message) alert(message);
}

function loadLocalAnswers() {
  try {
    return JSON.parse(localStorage.getItem("exam.answers") || "{}");
  } catch {
    return {};
  }
}

function formatTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}
