const $ = (s) => document.querySelector(s);
let students = [],
  examStarted = false,
  selectedId = "",
  adminSocket,
  adminReconnectTimer,
  detailLoadTimer,
  detailRequestSequence = 0,
  detailLastLoadedAt = 0,
  refreshSeconds = 0,
  isRefreshing = false,
  resumeAt = 0;
let questionSummary = normalizeQuestionSummary();
const body = $("#studentsBody");
$("#adminLoginForm").addEventListener("submit", login);
if (sessionStorage.getItem("adminToken")) enterAdmin();
async function login(e) {
  e.preventDefault();
  const r = await fetch("/api/admin/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("#adminPassword").value }),
  });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    $("#adminLoginError").textContent = data.error || "登录失败，请重试。";
    return;
  }
  sessionStorage.setItem("adminToken", (await r.json()).token);
  location.reload();
}
function enterAdmin() {
  $("#adminLogin").classList.add("hidden");
  $(".admin-console").classList.remove("hidden");
  $("#refreshBtn").addEventListener("click", loadSnapshot);
  $("#startExamBtn").addEventListener("click", startExam);
  $("#resetExamBtn").addEventListener("click", resetExam);
  $("#exportResultsBtn").addEventListener("click", exportResults);
  $("#detailRawBtn").addEventListener("click", () =>
    $("#detailRaw").classList.toggle("hidden"),
  );
  $(".question-bank-entry").addEventListener("click", openQuestionManager);
  connect();
  loadSnapshot();
  setInterval(refreshCycle, 1000);
}
function requireLogin() {
  clearTimeout(adminReconnectTimer);
  sessionStorage.removeItem("adminToken");
  const current = adminSocket;
  adminSocket = null;
  if (current) current.close();
  $(".admin-console").classList.add("hidden");
  $("#adminLogin").classList.remove("hidden");
  $("#adminLoginError").textContent = "登录已失效，请重新输入密码。";
  $("#adminPassword").focus();
}
function confirmAdminAction({
  title,
  message,
  confirmText = "确认",
  danger = false,
}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "admin-confirm-overlay";
    overlay.innerHTML = `<section class="admin-confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="adminConfirmTitle"><span class="admin-confirm-icon ${danger ? "danger" : ""}">${danger ? "!" : "→"}</span><span class="admin-overline">INVIGILATOR ACTION</span><h2 id="adminConfirmTitle">${title}</h2><p>${message}</p><div class="admin-confirm-actions"><button type="button" class="admin-secondary admin-confirm-cancel">取消</button><button type="button" class="admin-primary admin-confirm-ok ${danger ? "danger" : ""}">${confirmText}<span>→</span></button></div></section>`;
    document.body.append(overlay);
    const close = (result) => {
      overlay.classList.add("closing");
      setTimeout(() => overlay.remove(), 180);
      resolve(result);
    };
    overlay
      .querySelector(".admin-confirm-cancel")
      .addEventListener("click", () => close(false));
    overlay
      .querySelector(".admin-confirm-ok")
      .addEventListener("click", () => close(true));
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close(false);
    });
    requestAnimationFrame(() => overlay.classList.add("visible"));
    overlay
      .querySelector(danger ? ".admin-confirm-cancel" : ".admin-confirm-ok")
      .focus();
  });
}
function openQuestionManager(event) {
  event?.preventDefault();
  const panel = $("#questionEmbed"),
    frame = $("#questionFrame");
  $(".admin-console").classList.add("manager-opening");
  panel.classList.remove("hidden", "closing");
  panel.classList.add("entering");
  const reveal = () =>
    requestAnimationFrame(() => {
      panel.classList.remove("entering");
      panel.classList.add("ready");
    });
  if (frame.getAttribute("src")) reveal();
  else {
    frame.addEventListener("load", reveal, { once: true });
    frame.src = "/admin/questions";
  }
}
function closeQuestionManager() {
  const panel = $("#questionEmbed");
  panel.classList.remove("ready");
  panel.classList.add("closing");
  $(".admin-console").classList.remove("manager-opening");
  setTimeout(() => {
    panel.classList.add("hidden");
    panel.classList.remove("closing");
  }, 480);
}
window.addEventListener("message", (event) => {
  if (
    event.origin !== location.origin ||
    event.data?.type !== "question-manager-close"
  )
    return;
  closeQuestionManager();
});
function apiFetch(url, options = {}) {
  options.headers = {
    ...(options.headers || {}),
    Authorization: `Bearer ${sessionStorage.getItem("adminToken") || ""}`,
  };
  return fetch(url, options);
}
function refreshCycle() {
  const progress = $("#refreshProgress"),
    circle = $("#refreshProgressCircle"),
    label = $("#refreshProgressText");
  if (isRefreshing || Date.now() < resumeAt) return;
  refreshSeconds += 1;
  if (refreshSeconds >= 4) {
    isRefreshing = true;
    circle.style.strokeDashoffset = "0";
    label.textContent = "0s";
    progress?.setAttribute("aria-valuenow", "4");
    setTimeout(() => {
      loadSnapshot();
      label.textContent = "刷新";
      circle.style.strokeDashoffset = "97.4";
      progress?.setAttribute("aria-valuenow", "0");
    }, 500);
    setTimeout(() => {
      refreshSeconds = 1;
      isRefreshing = false;
      resumeAt = Date.now() + 1000;
      circle.style.strokeDashoffset = "73.05";
      label.textContent = "3s";
      progress?.setAttribute("aria-valuenow", "1");
    }, 1000);
    return;
  }
  const remaining = 4 - refreshSeconds;
  circle.style.strokeDashoffset = String(97.4 - (97.4 * refreshSeconds) / 4);
  label.textContent = `${remaining}s`;
  progress?.setAttribute("aria-valuenow", String(refreshSeconds));
}
function connect() {
  clearTimeout(adminReconnectTimer);
  const token = sessionStorage.getItem("adminToken") || "";
  if (!token) return requireLogin();
  const protocol = location.protocol === "https:" ? "wss" : "ws",
    current = new WebSocket(
      `${protocol}://${location.host}/ws/admin?token=${encodeURIComponent(token)}`,
    );
  adminSocket = current;
  current.addEventListener("open", () => badge("在线"));
  current.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "snapshot") {
      badge("在线");
      render(message);
    }
  });
  current.addEventListener("close", () => {
    if (adminSocket !== current) return;
    badge("连接中断");
    adminReconnectTimer = setTimeout(async () => {
      const r = await apiFetch("/api/admin/students").catch(() => null);
      if (r?.status === 401) return requireLogin();
      if (r?.ok) render(await r.json());
      connect();
    }, 1200);
  });
  current.addEventListener("error", () => badge("连接中断"));
}
function badge(t) {
  const e = $("#serverStatus");
  e.textContent = t;
  e.className = `admin-connection ${t === "在线" ? "online" : "danger"}`;
}
async function startExam() {
  if (
    examStarted ||
    !(await confirmAdminAction({
      title: "确认开始考试？",
      message: "所有候考考生会立即进入答题页。",
      confirmText: "开始考试",
    }))
  )
    return;
  const r = await apiFetch("/api/admin/exam/start", { method: "POST" }).catch(
    () => null,
  );
  if (r?.status === 401) return requireLogin();
  if (!r?.ok) return alert("开始考试失败，请检查连接后重试。");
  await loadSnapshot();
}
async function resetExam() {
  if (
    !(await confirmAdminAction({
      title: "确认重置考试？",
      message: "所有考生的答案、进度和提交状态都会被清空，并返回候考室。",
      confirmText: "重置考试",
      danger: true,
    }))
  )
    return;
  const r = await apiFetch("/api/admin/exam/reset", { method: "POST" }).catch(
    () => null,
  );
  if (r?.status === 401) return requireLogin();
  if (!r?.ok) return alert("重置考试失败，请检查连接后重试。");
  await loadSnapshot();
}
async function exportResults() {
  const r = await apiFetch("/api/admin/results.csv").catch(() => null);
  if (r?.status === 401) return requireLogin();
  if (!r?.ok) return alert("成绩导出失败，请稍后重试。");
  const blob = await r.blob(),
    url = URL.createObjectURL(blob),
    link = document.createElement("a");
  link.href = url;
  link.download = `考试成绩-${new Date().toLocaleDateString("zh-CN").replaceAll("/", "-")}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
async function loadSnapshot() {
  const r = await apiFetch("/api/admin/students").catch(() => null);
  if (r?.status === 401) return requireLogin();
  if (r?.ok) render(await r.json());
}
function render(s) {
  students = (s.students || [])
    .slice()
    .sort((a, b) => Number(b.currentScore || 0) - Number(a.currentScore || 0));
  examStarted = Boolean(s.exam?.started);
  questionSummary = normalizeQuestionSummary(s.questionSummary);
  $("#studentCount").textContent = `${students.length} 人`;
  $("#totalCount").textContent = students.length;
  $("#onlineCount").textContent = students.filter((x) => x.online).length;
  $("#alertCount").textContent = students.filter(
    (x) => x.hasDisconnected || Number(x.proctorEventCount || 0) > 0,
  ).length;
  $("#submittedCount").textContent = students.filter(
    (x) => x.status === "submitted",
  ).length;
  $("#lastUpdated").textContent = `同步于 ${clock(s.generatedAt)}`;
  $("#examStateTitle").textContent = examStarted ? "考试进行中" : "等待开考";
  $("#examStateText").textContent = examStarted
    ? `开考时间：${time(s.exam.startedAt)}`
    : "考生登记后会停留在候考室。";
  $("#startExamBtn").disabled = examStarted;
  $("#startExamBtn").innerHTML = examStarted
    ? "考试进行中 <span>•</span>"
    : "开始考试 <span>→</span>";
  body.innerHTML = students.length
    ? students.map(row).join("")
    : '<tr><td colspan="5" class="roster-empty">暂无考生</td></tr>';
  body
    .querySelectorAll("tr[data-id]")
    .forEach((r) =>
      r.addEventListener("click", () => showStudent(r.dataset.id)),
    );
  if (selectedId) {
    if (!students.some((student) => student.id === selectedId)) {
      clearSelectedStudent();
      return;
    }
    body
      .querySelector(`[data-id="${CSS.escape(selectedId)}"]`)
      ?.classList.add("selected");
    scheduleStudentDetail(selectedId);
  }
}
function row(s, index) {
  const n = Number(s.answerCount || 0);
  const proctorEvents = Number(s.proctorEventCount || 0);
  const alert = [
    s.hasDisconnected ? `断线 ${s.disconnectCount} 次` : "",
    proctorEvents ? `监考事件 ${proctorEvents} 次` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return `<tr data-id="${attr(s.id)}" class="${s.hasDisconnected || proctorEvents ? "attention" : ""} ${s.id === selectedId ? "selected" : ""}"><td><div class="roster-person"><span class="row-index">${index + 1}</span><div><strong>${html(s.nickname)}</strong><small>${html(s.contact)}</small></div></div></td><td><span class="state-label"><i class="state-dot ${s.online ? "online" : "offline"}"></i>${status(s.status)}</span></td><td><div class="row-progress"><span>${n} / ${questionSummary.total} 题</span>${progressSegments(s.answerCounts)}</div></td><td class="current-score">${Number(s.currentScore || 0)} 分</td><td><span class="attention-label">${alert || "无"}</span></td></tr>`;
}
function progressSegments(c = {}) {
  const totals = questionSummary.counts;
  const parts = [
    [c.paperOneHardware, totals.paperOneHardware],
    [c.paperOneSoftware, totals.paperOneSoftware],
    [c.paperOneAi, totals.paperOneAi],
    [c.paperOneC, totals.paperOneC],
    [c.paperTwo, totals.paperTwo],
    [c.paperThree, totals.paperThree],
  ];
  return `<div class="segmented-track">${parts
    .map(([raw, total]) => {
      const n = Number(raw || 0),
        p = total ? Math.min(100, Math.max(0, (n / total) * 100)) : 0;
      return `<i title="${n} / ${total}"><b style="width:${p}%"></b></i>`;
    })
    .join("")}</div>`;
}
async function showStudent(id) {
  clearTimeout(detailLoadTimer);
  detailLoadTimer = null;
  selectedId = id;
  body
    .querySelectorAll("tr.selected")
    .forEach((r) => r.classList.remove("selected"));
  body
    .querySelector(`[data-id="${CSS.escape(id)}"]`)
    ?.classList.add("selected");
  detailLastLoadedAt = Date.now();
  const requestSequence = ++detailRequestSequence;
  const r = await apiFetch(
    `/api/admin/student/${encodeURIComponent(id)}`,
  ).catch(() => null);
  if (r?.status === 401) return requireLogin();
  if (!r?.ok) return;
  if (requestSequence !== detailRequestSequence || selectedId !== id) return;
  const d = await r.json(),
    s = d.student || {},
    n = Number(s.answerCount || 0);
  $("#detailEmpty").classList.add("hidden");
  $("#detailContent").classList.remove("hidden");
  $("#detailAvatar").textContent = (s.nickname || "—").slice(0, 1);
  $("#detailName").textContent = s.nickname || "—";
  $("#detailMeta").textContent = `${s.contact || "—"} · ${s.major || "考生"}`;
  $("#detailStatus").innerHTML =
    `<span class="state-label"><i class="state-dot ${s.online ? "online" : "offline"}"></i>${s.online ? "在线" : "离线"}</span><span>${status(s.status)}</span>`;
  $("#detailProgressText").textContent = `${n} / ${questionSummary.total} 题`;
  $("#detailProgressBar").innerHTML = progressSegments(s.answerCounts).replace(
    /^<div class="segmented-track">|<\/div>$/g,
    "",
  );
  $("#detailPaperOne").textContent =
    d.openQuestion?.phase === 1
      ? "进行中"
      : d.openQuestion?.phase > 1
        ? "已完成"
        : "—";
  $("#detailPaperTwo").textContent =
    d.openQuestion?.phase === 2
      ? "进行中"
      : d.openQuestion?.phase > 2
        ? "已完成"
        : "—";
  $("#detailPaperThree").textContent =
    s.status === "submitted"
      ? "已提交"
      : d.openQuestion?.phase === 3
        ? "进行中"
        : "—";
  const logs = (d.logs || []).slice(-5).reverse();
  $("#detailTimeline").innerHTML = logs.length
    ? logs
        .map(
          (l, i) =>
            `<div class="timeline-item"><i class="timeline-dot ${i === 0 ? "active" : ""}"></i><div><strong>${logLabel(l.type)}</strong><small>${time(l.time)}</small></div></div>`,
        )
        .join("")
    : '<div class="timeline-empty">暂无连接记录</div>';
  $(`#detailRaw`).textContent = JSON.stringify(d, null, 2);
}
function scheduleStudentDetail(id) {
  if (detailLoadTimer) return;
  const wait = Math.max(0, 1000 - (Date.now() - detailLastLoadedAt));
  detailLoadTimer = setTimeout(() => {
    detailLoadTimer = null;
    if (selectedId === id) showStudent(id);
  }, wait);
}
function clearSelectedStudent() {
  selectedId = "";
  clearTimeout(detailLoadTimer);
  detailLoadTimer = null;
  detailRequestSequence += 1;
  $("#detailContent").classList.add("hidden");
  $("#detailEmpty").classList.remove("hidden");
}
function normalizeQuestionSummary(value = {}) {
  const source = value.counts || {};
  const counts = Object.fromEntries(
    [
      "paperOneHardware",
      "paperOneSoftware",
      "paperOneAi",
      "paperOneC",
      "paperTwo",
      "paperThree",
    ].map((key) => [key, Math.max(0, Number(source[key] || 0))]),
  );
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return { total, counts };
}
function status(s) {
  return (
    {
      waiting: "候考中",
      in_progress: "答题中",
      submitted: "已提交",
      registered: "已登记",
    }[s] ||
    s ||
    "未知"
  );
}
function logLabel(s) {
  return (
    {
      registered: "考生登记",
      connected: "进入考试页面",
      reconnected: "重新连接",
      disconnected: "连接中断",
      left_after_submission: "提交后离线",
      revisited: "重新进入",
      copy_blocked: "已阻止复制/剪切",
      screen_capture_key: "截屏快捷键尝试",
      page_hidden: "页面切换或被隐藏",
      window_blurred: "考试页面失焦",
    }[s] ||
    s ||
    "系统事件"
  );
}
function clock(v) {
  return v
    ? new Date(v).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}
function time(v) {
  return v ? new Date(v).toLocaleString("zh-CN", { hour12: false }) : "—";
}
function html(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function attr(v) {
  return html(v).replaceAll("'", "&#039;");
}
