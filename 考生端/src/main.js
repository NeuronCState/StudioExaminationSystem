import { normalizeAddress } from "./address.js";

const form = document.querySelector("#connectForm");
const input = document.querySelector("#serverAddress");
const statusBox = document.querySelector("#status");

const savedAddress = localStorage.getItem("exam.serverAddress");
if (savedAddress) {
  input.value = savedAddress;
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const address = normalizeAddress(input.value);
  if (!address) {
    statusBox.textContent = "地址格式不正确，请输入监考端 IP 和端口。";
    statusBox.className = "status danger";
    input.focus();
    return;
  }

  statusBox.textContent = "正在连接监考端...";
  statusBox.className = "status";

  localStorage.setItem("exam.serverAddress", address);
  const examWindow = window.open("about:blank", "_blank");
  if (!examWindow) {
    statusBox.textContent = "浏览器阻止了新窗口，请允许弹窗后重试。";
    statusBox.className = "status danger";
    return;
  }
  examWindow.opener = null;
  examWindow.location.replace(address);
  statusBox.textContent = "考试页面已打开。";
  statusBox.className = "status ok";
});
