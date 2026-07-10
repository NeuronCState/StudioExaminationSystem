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

  localStorage.setItem("exam.serverAddress", address);
  window.open(address, "_blank", "noopener,noreferrer");
  statusBox.textContent = "考试页面已打开。";
  statusBox.className = "status ok";
});

function normalizeAddress(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}
