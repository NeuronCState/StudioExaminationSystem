# 考生端

这是一个 Tauri 考生客户端。它只负责输入监考端地址并打开考试页面，考试逻辑仍由监考端提供。

## 开发环境

需要安装：

- Node.js
- Rust
- Tauri 依赖环境

第一次构建前：

```bash
npm install
```

## 本地开发

```bash
npm run dev
```

## 打包

Windows x64 需要在 Windows 上构建：

```bash
npm run build:win-x64
```

macOS x64：

```bash
rustup target add x86_64-apple-darwin
npm run build:mac-x64
```

macOS arm64：

```bash
rustup target add aarch64-apple-darwin
npm run build:mac-arm64
```

macOS 通用包：

```bash
rustup target add x86_64-apple-darwin aarch64-apple-darwin
npm run build:mac-universal
```

构建产物通常位于：

```text
src-tauri/target/
```

说明：`npm run build:*` 会先用 Vite 构建启动页，再由 Tauri 打包桌面应用。

## 鸿蒙

Tauri 当前不适合作为鸿蒙打包方案。鸿蒙建议使用以下二选一：

- 直接用系统浏览器访问监考端地址。
- 单独开发 ArkTS + Web 组件客户端，加载同一个监考端考试页面。
