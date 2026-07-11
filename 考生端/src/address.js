export function normalizeAddress(value) {
  const input = String(value ?? "").trim();
  if (!input) return "";

  try {
    const url = new URL(
      /^https?:\/\//i.test(input) ? input : `http://${input}`,
    );
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return "";
    if (url.username || url.password) return "";
    return `${url.origin}/`;
  } catch {
    return "";
  }
}
