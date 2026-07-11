const { test, expect } = require("@playwright/test");

test("proctor and candidate complete waiting, start, question-bank, and reset flow", async ({
  browser,
}) => {
  const adminContext = await browser.newContext();
  const studentContext = await browser.newContext();
  const admin = await adminContext.newPage();
  const student = await studentContext.newPage();
  const errors = [];
  admin.on("pageerror", (error) => errors.push(`admin: ${error.message}`));
  student.on("pageerror", (error) => errors.push(`student: ${error.message}`));

  await admin.goto("/admin");
  await admin.getByLabel("访问密码").fill("e2e-release-password");
  await admin.getByRole("button", { name: /进入管理台/ }).click();
  await expect(admin.locator(".admin-console")).toBeVisible();
  await expect(admin.locator("#serverStatus")).toHaveText("在线");

  await student.goto("/");
  await student.getByLabel("姓名").fill("端到端考生");
  await student.getByLabel("联系电话").fill("13700000000");
  await student.getByRole("button", { name: /进入候考室/ }).click();
  await expect(
    student.getByRole("heading", { name: "请等待开考" }),
  ).toBeVisible();
  await expect(student.locator("#connectionBadge")).toHaveText("在线");
  await expect(admin.locator("#studentCount")).toHaveText("1 人");
  await expect(admin.locator("#studentsBody")).toContainText("端到端考生");

  await admin.evaluate(async () => {
    const token = sessionStorage.getItem("adminToken");
    const headers = { Authorization: `Bearer ${token}` };
    const bankResponse = await fetch("/api/admin/question-bank", { headers });
    const { bank } = await bankResponse.json();
    const question = bank.questions.find((item) => item.id === "hardware-1");
    const response = await fetch(`/api/admin/questions/${question.id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        revision: question.revision,
        description: "开考刷新验证题目",
      }),
    });
    if (!response.ok) throw new Error(`题库更新失败：${response.status}`);
  });

  await admin.getByRole("button", { name: /开始考试/ }).click();
  const startDialog = admin.getByRole("dialog");
  await expect(startDialog).toBeVisible();
  await startDialog.getByRole("button", { name: /开始考试/ }).click();
  await expect(
    student.getByRole("heading", { name: "选择你想先回答的板块。" }),
  ).toBeVisible();
  await expect(admin.locator("#examStateTitle")).toHaveText("考试进行中");

  await student.getByRole("button", { name: /硬件开发/ }).click();
  await expect(student.locator("#questionDescription")).toContainText(
    "开考刷新验证题目",
  );
  await student.getByRole("button", { name: /返回板块/ }).click();

  await student.getByRole("button", { name: /提交第一卷/ }).click();
  await expect(student.locator("#instructionNumber")).toHaveText("02");
  await student.getByRole("button", { name: /开始答题/ }).click();
  student.once("dialog", (dialog) => dialog.accept());
  await student.getByRole("button", { name: "提交本卷" }).click();
  await expect(student.locator("#instructionNumber")).toHaveText("03");
  await student.getByRole("button", { name: /开始答题/ }).click();
  await student.locator("#textAnswer").fill("端到端第三卷作答");
  await student.locator("#htmlFile").setInputFiles({
    name: "e2e-answer.html",
    mimeType: "text/html",
    buffer: Buffer.from(
      "<!doctype html><title>隔离预览成功</title><body>安全内容<script>document.body.dataset.executed='yes'</script></body>",
    ),
  });
  student.once("dialog", (dialog) => dialog.accept());
  await student.getByRole("button", { name: /提交全部答卷/ }).click();
  await expect(
    student.getByRole("heading", { name: "答卷已上传。" }),
  ).toBeVisible();
  await expect(admin.locator("#submittedCount")).toHaveText("1");

  await admin.getByRole("button", { name: /审阅第三卷/ }).click();
  await expect(admin.locator("#reviewWorkspace")).toBeVisible();
  const previewFrame = admin.frameLocator("#submissionPreview");
  await expect(previewFrame.locator("body")).toContainText("安全内容");
  await expect(previewFrame.locator("body")).not.toHaveAttribute(
    "data-executed",
    "yes",
  );
  await admin.locator("#reviewScore").fill("80");
  await admin.getByRole("button", { name: /保存分数/ }).click();
  await expect(admin.locator("#saveReviewStatus")).toContainText(
    "已保存 80 分",
  );
  await admin.getByRole("button", { name: "返回监考台" }).click();
  await expect(admin.locator("#reviewWorkspace")).toBeHidden();

  await admin.getByRole("link", { name: /进入题库管理/ }).click();
  const questionFrame = admin.frameLocator("#questionFrame");
  await expect(questionFrame.locator("body")).toContainText("题库");
  await questionFrame.getByRole("button", { name: "新建题目" }).click();
  await questionFrame.locator("#description").fill("缺少答案的题目");
  await questionFrame.getByRole("button", { name: "保存修改" }).click();
  await expect(questionFrame.locator("#saveState")).toContainText(
    "答案不能为空",
  );
  await questionFrame.locator('a[href="/admin"]').first().click();
  await expect(admin.locator("#questionEmbed")).toBeHidden();

  await admin.getByRole("button", { name: "重置考试" }).click();
  const resetDialog = admin.getByRole("dialog");
  await expect(resetDialog).toBeVisible();
  await resetDialog.getByRole("button", { name: /重置考试/ }).click();
  await expect(
    student.getByRole("button", { name: /进入候考室/ }),
  ).toBeVisible();
  await expect(admin.locator("#studentCount")).toHaveText("0 人");
  expect(errors).toEqual([]);

  await adminContext.close();
  await studentContext.close();
});

test("public pages contain no broken internal links or images", async ({
  page,
  request,
  baseURL,
}) => {
  for (const pathname of ["/", "/admin", "/admin/questions"]) {
    await page.goto(pathname);
    const hrefs = await page
      .locator("a[href]")
      .evaluateAll((links) => [
        ...new Set(
          links.map((link) => link.getAttribute("href")).filter(Boolean),
        ),
      ]);
    for (const href of hrefs) {
      if (
        href.startsWith("#") ||
        href.startsWith("mailto:") ||
        href.startsWith("tel:")
      )
        continue;
      const url = new URL(href, baseURL).href;
      if (!url.startsWith(baseURL)) continue;
      const response = await request.get(url);
      expect(
        response.ok(),
        `Broken link ${href} on ${pathname}: ${response.status()}`,
      ).toBeTruthy();
    }
    const sources = await page
      .locator("img[src]")
      .evaluateAll((images) =>
        images.map((image) => image.getAttribute("src")).filter(Boolean),
      );
    for (const source of sources) {
      if (source.startsWith("data:")) continue;
      const response = await request.get(new URL(source, baseURL).href);
      expect(
        response.ok(),
        `Broken image ${source} on ${pathname}`,
      ).toBeTruthy();
      expect(response.headers()["content-type"]).toMatch(/^image\//);
    }
  }
});

test("candidate copy is blocked while paste and proctor-event reporting work", async ({
  browser,
}) => {
  const adminContext = await browser.newContext();
  const studentContext = await browser.newContext();
  const admin = await adminContext.newPage();
  const student = await studentContext.newPage();

  await admin.goto("/admin");
  await admin.getByLabel("访问密码").fill("e2e-release-password");
  await admin.getByRole("button", { name: /进入管理台/ }).click();
  await student.goto("/");
  await student.getByLabel("姓名").fill("监考事件考生");
  await student.getByLabel("联系电话").fill("13800000000");
  await student.getByRole("button", { name: /进入候考室/ }).click();
  await admin.getByRole("button", { name: /开始考试/ }).click();
  await admin
    .getByRole("dialog")
    .getByRole("button", { name: /开始考试/ })
    .click();
  await expect(student.locator("#paperOnePanel")).toBeVisible();

  const behavior = await student.evaluate(() => {
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    document.dispatchEvent(copy);
    document.dispatchEvent(paste);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "PrintScreen", code: "PrintScreen" }),
    );
    window.dispatchEvent(new Event("blur"));
    return {
      copyBlocked: copy.defaultPrevented,
      pasteBlocked: paste.defaultPrevented,
    };
  });
  expect(behavior).toEqual({ copyBlocked: true, pasteBlocked: false });

  await expect(admin.locator("#studentsBody")).toContainText("监考事件 3 次");
  await admin.getByText("监考事件考生", { exact: true }).click();
  await expect(admin.locator("#detailTimeline")).toContainText(
    "截屏快捷键尝试",
  );
  await expect(admin.locator("#detailTimeline")).toContainText("考试页面失焦");

  await adminContext.close();
  await studentContext.close();
});
