import { invoke } from "@tauri-apps/api/core";

const form = document.querySelector("#connectForm");
const input = document.querySelector("#serverAddress");
const statusBox = document.querySelector("#status");

const savedAddress = localStorage.getItem("exam.serverAddress");
if (savedAddress) {
  input.value = savedAddress;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const address = normalizeAddress(input.value);
  if (!address) return;

  statusBox.textContent = "正在连接监考端...";
  statusBox.className = "status";

  try {
    localStorage.setItem("exam.serverAddress", address);
    await invoke("open_exam_window", { url: address });
    statusBox.textContent = "考试窗口已打开。";
    statusBox.className = "status ok";
  } catch (error) {
    statusBox.textContent = `无法打开考试页面：${String(error)}`;
    statusBox.className = "status danger";
  }
});

function normalizeAddress(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}
