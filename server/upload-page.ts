// The page behind a one-time upload link, so a file can be added from a phone or computer.
import express, { type Express } from "express";
import rateLimit from "express-rate-limit";
import { ALLOWED_EXTENSIONS, MAX_FILE_BYTES, UploadError, type UploadStore } from "./uploads";

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Загрузка вложений</title></head><body>
<h1>Вложения для письма</h1><p>Выберите файлы (до 20 МБ каждый). Загрузка ничего не отправляет.</p>
<input id="files" type="file" multiple accept="${ALLOWED_EXTENSIONS.map(e => "." + e).join(",")}">
<ul id="log"></ul><script src="/upload.js"></script></body></html>`;

// Served as a file because the security headers forbid inline scripts.
const SCRIPT = `const input = document.getElementById("files"), log = document.getElementById("log");
input.addEventListener("change", async () => {
  for (const file of input.files) {
    const li = document.createElement("li"); li.textContent = file.name + ": загружается"; log.appendChild(li);
    try {
      const r = await fetch(location.pathname, { method: "POST", body: file,
        headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(file.name) } });
      const j = await r.json();
      li.textContent = file.name + ": " + (r.ok ? "готово" : "ошибка " + j.error);
    } catch { li.textContent = file.name + ": ошибка сети"; }
  }
  input.value = "";
});`;

export function setupUploadPage(app: Express, uploads: UploadStore) {
  const limit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
  app.get("/upload.js", (_req, res) => res.type("application/javascript").send(SCRIPT));
  app.get("/upload/:token", limit, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!uploads.linkOpen(String(req.params.token))) return res.status(404).type("text/plain; charset=utf-8").send("Ссылка недействительна или истекла.");
    res.type("html").send(PAGE);
  });
  app.post("/upload/:token", limit,
    (req, res, next) => (uploads.linkOpen(String(req.params.token)) ? next() : res.status(404).json({ error: "LINK_EXPIRED" })),
    express.raw({ type: "application/octet-stream", limit: MAX_FILE_BYTES, inflate: false }),
    (req, res) => {
      try {
        const name = decodeURIComponent(String(req.headers["x-file-name"] ?? ""));
        const meta = uploads.putViaLink(String(req.params.token), name, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        res.status(201).json({ name: meta.name, size: meta.size });
      } catch (e) {
        res.status(400).json({ error: e instanceof UploadError ? e.message : "INVALID_UPLOAD" });
      }
    });
  app.use("/upload", (_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(413).json({ error: "FILE_TOO_LARGE" }); });
}
