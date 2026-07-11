const review$ = (selector) => document.querySelector(selector);
const reviewMotion = { duration: 480, easing: "cubic-bezier(.22,1,.36,1)" };
let reviewStudents = [];
let reviewSelectedId = "";
let reviewDetail = null;
let reviewTab = "html";
let previewUrl = "";
let reviewRequestSequence = 0;

document.body.insertBefore(
  review$("#reviewWorkspace"),
  review$("#questionEmbed"),
);
review$("#reviewEntryBtn").addEventListener("click", openReviewWorkspace);
review$("#closeReviewBtn").addEventListener("click", closeReviewWorkspace);
review$("#queueRefresh").addEventListener("click", loadReviewQueue);
review$("#queueSort").addEventListener("change", renderReviewQueue);
review$("#prevCandidate").addEventListener("click", () =>
  moveReviewCandidate(-1),
);
review$("#nextCandidate").addEventListener("click", () =>
  moveReviewCandidate(1),
);
review$("#openPreview").classList.add("hidden");
review$("#saveReview").addEventListener("click", saveReview);
document
  .querySelectorAll(".answer-tab")
  .forEach((tab) =>
    tab.addEventListener("click", () => switchReviewTab(tab.dataset.tab)),
  );

function openReviewWorkspace() {
  const workspace = review$("#reviewWorkspace");
  review$(".admin-console").classList.add("manager-opening");
  workspace.classList.remove("hidden");
  workspace.style.transition = `opacity ${reviewMotion.duration}ms ${reviewMotion.easing}, transform ${reviewMotion.duration}ms ${reviewMotion.easing}`;
  workspace.style.opacity = "0";
  workspace.style.transform = "translateX(32px)";
  workspace.getBoundingClientRect();
  workspace.style.opacity = "1";
  workspace.style.transform = "none";
  loadReviewQueue();
}

function closeReviewWorkspace() {
  reviewRequestSequence += 1;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = "";
  review$("#submissionPreview").removeAttribute("src");
  const workspace = review$("#reviewWorkspace");
  workspace.style.opacity = "0";
  workspace.style.transform = "translateX(32px)";
  review$(".admin-console").classList.remove("manager-opening");
  setTimeout(() => {
    workspace.classList.add("hidden");
    workspace.style.removeProperty("opacity");
    workspace.style.removeProperty("transform");
    workspace.style.removeProperty("transition");
  }, reviewMotion.duration);
}

function reviewApi(url, options = {}) {
  options.headers = {
    ...(options.headers || {}),
    Authorization: `Bearer ${sessionStorage.getItem("adminToken") || ""}`,
  };
  return fetch(url, options);
}

async function loadReviewQueue() {
  const response = await reviewApi("/api/admin/students", {
    cache: "no-store",
  }).catch(() => null);
  if (response?.status === 401) return requireLogin();
  if (!response?.ok) return;
  const data = await response.json();
  reviewStudents = (data.students || [])
    .filter((student) => student.status === "submitted")
    .sort(
      (a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0),
    );
  renderReviewQueue();
  if (
    reviewSelectedId &&
    reviewStudents.some((student) => student.id === reviewSelectedId)
  ) {
    await selectReviewCandidate(reviewSelectedId);
  } else if (reviewStudents[0]) {
    await selectReviewCandidate(reviewStudents[0].id);
  } else {
    reviewSelectedId = "";
    reviewDetail = null;
    reviewRequestSequence += 1;
    review$("#stageContent").classList.add("hidden");
    review$("#stageEmpty").classList.remove("hidden");
  }
}

function renderReviewQueue() {
  const rows = orderedReviewStudents();
  updateCandidateNavigation(rows);
  review$("#candidateQueue").innerHTML = rows.length
    ? rows
        .map(
          (student, index) =>
            `<button class="queue-row ${student.id === reviewSelectedId ? "selected" : ""}" data-id="${escapeAttr(student.id)}" type="button"><span class="queue-index">${String(index + 1).padStart(2, "0")}</span><span><strong>${escapeHtml(student.nickname)}</strong><small>${reviewClock(student.submittedAt)} · ${escapeHtml(student.major || "未填写专业")}</small></span></button>`,
        )
        .join("")
    : '<div class="queue-empty">暂无已提交的第三卷答卷</div>';
  review$("#candidateQueue")
    .querySelectorAll(".queue-row")
    .forEach((row) =>
      row.addEventListener("click", () =>
        selectReviewCandidate(row.dataset.id),
      ),
    );
}

function orderedReviewStudents() {
  const sort = review$("#queueSort").value;
  return [...reviewStudents].sort((a, b) => {
    if (sort === "name") return a.nickname.localeCompare(b.nickname, "zh-CN");
    if (sort === "review")
      return Number(b.reviewScore || 0) - Number(a.reviewScore || 0);
    return new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0);
  });
}

async function selectReviewCandidate(id) {
  reviewSelectedId = id;
  renderReviewQueue();
  const requestSequence = ++reviewRequestSequence;
  const response = await reviewApi(
    `/api/admin/student/${encodeURIComponent(id)}`,
    { cache: "no-store" },
  ).catch(() => null);
  if (response?.status === 401) return requireLogin();
  if (!response?.ok) return;
  if (requestSequence !== reviewRequestSequence || reviewSelectedId !== id)
    return;
  reviewDetail = await response.json();
  await renderReviewDetail(requestSequence);
}

async function renderReviewDetail(requestSequence) {
  const student = reviewDetail.student || {};
  const files = reviewDetail.uploadedFiles || [];
  review$("#stageEmpty").classList.add("hidden");
  review$("#stageContent").classList.remove("hidden");
  review$("#stageTitle").textContent =
    `${student.nickname || "考生"} · 第三卷答卷`;
  review$("#stageKicker").textContent =
    `${student.contact || "未填写联系方式"} · ${student.major || "考生"}`;
  review$("#candidateName").textContent = student.nickname || "—";
  review$("#candidateMeta").textContent =
    `${student.contact || "—"} · ${student.major || "考生"}`;
  review$("#candidateAvatar").textContent = (student.nickname || "—").slice(
    0,
    1,
  );
  review$("#submittedAt").textContent = reviewDate(student.submittedAt);
  review$("#submittedFiles").textContent = files.length
    ? files.map((file) => file.originalName).join("、")
    : "无 HTML 文件";
  updateCandidateNavigation(orderedReviewStudents());
  review$("#reviewScore").value = Number.isInteger(
    Number(reviewDetail.review?.score),
  )
    ? reviewDetail.review.score
    : "";

  const htmlFile = files.find(
    (file) => /html?$/i.test(file.originalName) || /html/i.test(file.type),
  );
  const frame = review$("#submissionPreview");
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = "";
  review$("#previewEmpty").classList.toggle("hidden", !htmlFile);
  frame.classList.toggle("hidden", !htmlFile);
  if (htmlFile) {
    review$("#previewFileName").textContent = htmlFile.originalName;
    review$("#previewFileMeta").textContent =
      `${reviewBytes(htmlFile.size)} · 正在加载`;
    const response = await reviewApi(
      `/api/admin/student/${encodeURIComponent(reviewSelectedId)}/file/${encodeURIComponent(htmlFile.savedName)}`,
    ).catch(() => null);
    if (response?.status === 401) return requireLogin();
    if (
      requestSequence !== reviewRequestSequence ||
      reviewSelectedId !== student.id
    )
      return;
    if (response?.ok) {
      const source = await response.text();
      if (
        requestSequence !== reviewRequestSequence ||
        reviewSelectedId !== student.id
      )
        return;
      const previewPolicy =
        '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob:; style-src \'unsafe-inline\'; font-src data:">';
      previewUrl = URL.createObjectURL(
        new Blob([previewPolicy, source], { type: "text/html" }),
      );
      frame.src = previewUrl;
      review$("#previewFileMeta").textContent =
        `${reviewBytes(htmlFile.size)} · 已隔离`;
    } else {
      frame.removeAttribute("src");
      frame.classList.add("hidden");
      review$("#previewEmpty").classList.remove("hidden");
      review$("#previewFileMeta").textContent = "预览加载失败";
    }
  } else {
    review$("#previewFileName").textContent = "未提交 HTML 文件";
    review$("#previewFileMeta").textContent = "仅有文字作答";
    frame.removeAttribute("src");
  }
  review$("#textAnswer").textContent =
    reviewDetail.answers?.["p3-game"] || "该考生没有填写文字作答。";
  switchReviewTab(reviewTab);
}

function switchReviewTab(tab) {
  reviewTab = tab;
  document
    .querySelectorAll(".answer-tab")
    .forEach((button) =>
      button.classList.toggle("active", button.dataset.tab === tab),
    );
  const textMode = tab === "text";
  const frame = review$("#submissionPreview");
  review$("#textAnswerPanel").classList.toggle("hidden", !textMode);
  frame.classList.toggle("hidden", textMode || !frame.hasAttribute("src"));
  review$("#previewEmpty").classList.toggle(
    "hidden",
    textMode || frame.hasAttribute("src"),
  );
}

function moveReviewCandidate(step) {
  const rows = orderedReviewStudents();
  const index = rows.findIndex((student) => student.id === reviewSelectedId);
  const next = rows[index + step];
  if (next) selectReviewCandidate(next.id);
}

function updateCandidateNavigation(rows) {
  const index = rows.findIndex((student) => student.id === reviewSelectedId);
  review$("#candidatePosition").textContent =
    index >= 0 ? `${index + 1} / ${rows.length}` : "—";
  review$("#prevCandidate").disabled = index <= 0;
  review$("#nextCandidate").disabled = index < 0 || index >= rows.length - 1;
}

async function saveReview() {
  if (!reviewSelectedId) return;
  const score = Number(review$("#reviewScore").value);
  if (!Number.isInteger(score) || score < 0 || score > 80) {
    review$("#saveReviewStatus").textContent = "请输入 0–80 之间的整数分数。";
    review$("#reviewScore").focus();
    return;
  }
  const response = await reviewApi(
    `/api/admin/student/${encodeURIComponent(reviewSelectedId)}/review`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ score }),
    },
  ).catch(() => null);
  if (response?.status === 401) return requireLogin();
  if (!response?.ok) {
    review$("#saveReviewStatus").textContent = "保存失败，请重试。";
    return;
  }
  review$("#saveReviewStatus").textContent =
    `已保存 ${score} 分 · ${reviewClock(new Date())}`;
  await loadReviewQueue();
}

function reviewDate(value) {
  return value
    ? new Date(value).toLocaleString("zh-CN", { hour12: false })
    : "—";
}
function reviewClock(value) {
  return value
    ? new Date(value).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
}
function reviewBytes(bytes) {
  const size = Number(bytes || 0);
  return size > 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(2)} MB`
    : `${Math.max(1, Math.round(size / 1024))} KB`;
}
function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
function escapeAttr(value) {
  return escapeHtml(value).replaceAll("'", "&#039;");
}
