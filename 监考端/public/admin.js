const studentsBody = document.querySelector("#studentsBody");
const studentCount = document.querySelector("#studentCount");
const serverStatus = document.querySelector("#serverStatus");
const detailBox = document.querySelector("#detailBox");
const refreshBtn = document.querySelector("#refreshBtn");
const startExamBtn = document.querySelector("#startExamBtn");
const examStateTitle = document.querySelector("#examStateTitle");
const examStateText = document.querySelector("#examStateText");
const onlineCount = document.querySelector("#onlineCount");
const alertCount = document.querySelector("#alertCount");
const submittedCount = document.querySelector("#submittedCount");

let students = [];
let examStarted = false;

refreshBtn.addEventListener("click", loadSnapshot);
startExamBtn.addEventListener("click", startExam);

connectAdminEvents();
loadSnapshot();

function connectAdminEvents() {
  const source = new EventSource("/api/admin/events");
  source.addEventListener("snapshot", (event) => {
    serverStatus.textContent = "已连接";
    serverStatus.className = "badge ok";
    renderSnapshot(JSON.parse(event.data));
  });
  source.onerror = () => {
    serverStatus.textContent = "连接中断";
    serverStatus.className = "badge danger";
  };
}

async function startExam() {
  if (examStarted) return;
  if (!confirm("确认开始考试？所有候考考生会立即进入答题页。")) return;

  const response = await fetch("/api/admin/exam/start", { method: "POST" });
  if (!response.ok) {
    alert("开考失败，请检查服务状态。");
    return;
  }
  await loadSnapshot();
}

async function loadSnapshot() {
  const response = await fetch("/api/admin/students");
  const data = await response.json();
  renderSnapshot(data);
}

function renderSnapshot(snapshot) {
  students = snapshot.students || [];
  examStarted = Boolean(snapshot.exam?.started);
  studentCount.textContent = `${students.length} 人`;
  onlineCount.textContent = String(students.filter((student) => student.online).length);
  alertCount.textContent = String(students.filter((student) => student.hasDisconnected).length);
  submittedCount.textContent = String(students.filter((student) => student.status === "submitted").length);
  renderExamState(snapshot.exam);

  if (students.length === 0) {
    studentsBody.innerHTML = '<tr><td colspan="8" class="empty">暂无考生</td></tr>';
    return;
  }

  studentsBody.innerHTML = "";
  for (const student of students) {
    const row = document.createElement("tr");
    if (student.hasDisconnected) row.classList.add("danger-row");
    row.innerHTML = `
      <td>${escapeHtml(student.nickname)}</td>
      <td>${escapeHtml(student.contact)}</td>
      <td>${renderStatus(student.status)}</td>
      <td><span class="status-dot ${student.online ? "online" : "offline"}"></span>${student.online ? "在线" : "离线"}</td>
      <td>${student.hasDisconnected ? "曾断线" : "无"}</td>
      <td>${student.disconnectCount}</td>
      <td>${formatTime(student.lastDisconnectAt)}</td>
      <td>${formatTime(student.lastSavedAt)}</td>
    `;
    row.addEventListener("click", () => showStudent(student.id));
    studentsBody.appendChild(row);
  }
}

function renderExamState(exam) {
  if (exam?.started) {
    examStateTitle.textContent = "考试进行中";
    examStateText.textContent = `开考时间：${formatTime(exam.startedAt)}`;
    startExamBtn.textContent = "已开始";
    startExamBtn.disabled = true;
  } else {
    examStateTitle.textContent = "等待开考";
    examStateText.textContent = "考生登记后会停留在候考室。";
    startExamBtn.textContent = "开始考试";
    startExamBtn.disabled = false;
  }
}

function renderStatus(status) {
  const labels = {
    waiting: "候考中",
    in_progress: "答题中",
    submitted: "已提交",
    registered: "已登记"
  };
  const label = labels[status] || status || "未知";
  return `<span class="status-pill">${label}</span>`;
}

async function showStudent(id) {
  const response = await fetch(`/api/admin/student/${encodeURIComponent(id)}`);
  if (!response.ok) {
    detailBox.textContent = "读取失败";
    return;
  }
  const data = await response.json();
  detailBox.textContent = JSON.stringify(data, null, 2);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}
