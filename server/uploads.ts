// Short-lived in-memory store for files waiting to be attached. Nothing here sends anything.
import { createHash, randomBytes, randomUUID } from "node:crypto";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;
const MAX_STORE_BYTES = 80 * 1024 * 1024;
const FILE_TTL = 60 * 60_000;
const LINK_TTL = 30 * 60_000;

const TYPES: Record<string, string> = {
  pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  txt: "text/plain", csv: "text/csv", ics: "text/calendar", zip: "application/zip",
};
export const ALLOWED_EXTENSIONS = Object.keys(TYPES);

export type FileMeta = { name: string; mime: string; size: number; sha256: string };
export type StoredFile = FileMeta & { data: Buffer };
export type UploadMeta = FileMeta & { uploadId: string };

export class UploadError extends Error {}

/** MIME type comes from the extension only, never from what the caller claims. */
export function checkFile(name: string, data: Buffer): StoredFile {
  const clean = name.trim();
  if (!clean || clean.length > 200 || /[\x00-\x1f\x7f/\\"]/.test(clean)) throw new UploadError("INVALID_FILE_NAME");
  const ext = clean.includes(".") ? clean.slice(clean.lastIndexOf(".") + 1).toLowerCase() : "";
  if (!Object.hasOwn(TYPES, ext)) throw new UploadError("FILE_TYPE_NOT_ALLOWED");
  if (!data.length) throw new UploadError("EMPTY_FILE");
  if (data.length > MAX_FILE_BYTES) throw new UploadError("FILE_TOO_LARGE");
  return { name: clean, mime: TYPES[ext], size: data.length, sha256: createHash("sha256").update(data).digest("hex"), data };
}

export class UploadStore {
  private files = new Map<string, StoredFile & { expires: number }>();
  private links = new Map<string, { id: string; expires: number; uploadIds: string[] }>();
  constructor(private now: () => number = Date.now) {}

  private prune() {
    const t = this.now();
    for (const [k, f] of this.files) if (f.expires <= t) this.files.delete(k);
    for (const [k, l] of this.links) if (l.expires <= t) this.links.delete(k);
  }
  put(name: string, data: Buffer): UploadMeta {
    this.prune();
    const f = checkFile(name, data);
    let used = f.size;
    for (const x of this.files.values()) used += x.size;
    if (used > MAX_STORE_BYTES) throw new UploadError("UPLOAD_STORE_FULL");
    const uploadId = randomUUID();
    this.files.set(uploadId, { ...f, expires: this.now() + FILE_TTL });
    return { uploadId, name: f.name, mime: f.mime, size: f.size, sha256: f.sha256 };
  }
  /** Files for one message, in the given order. */
  take(ids: string[]): StoredFile[] {
    this.prune();
    const out = ids.map(id => {
      const f = this.files.get(id);
      if (!f) throw new UploadError("UPLOAD_NOT_FOUND");
      const { expires: _e, ...file } = f;
      return file;
    });
    if (out.reduce((n, f) => n + f.size, 0) > MAX_MESSAGE_BYTES) throw new UploadError("ATTACHMENTS_TOO_LARGE");
    return out;
  }
  /** A secret upload-only link: whoever has it can add files, but cannot read or send anything. */
  createLink() {
    this.prune();
    if (this.links.size >= 20) throw new UploadError("TOO_MANY_LINKS");
    const token = randomBytes(32).toString("base64url"), id = randomUUID();
    this.links.set(token, { id, expires: this.now() + LINK_TTL, uploadIds: [] });
    return { token, linkId: id, expiresInMinutes: LINK_TTL / 60_000 };
  }
  linkOpen(token: string) { this.prune(); return this.links.has(token); }
  putViaLink(token: string, name: string, data: Buffer): UploadMeta {
    this.prune();
    const link = this.links.get(token);
    if (!link) throw new UploadError("LINK_EXPIRED");
    if (link.uploadIds.length >= MAX_FILES_PER_MESSAGE) throw new UploadError("TOO_MANY_FILES");
    const meta = this.put(name, data);
    link.uploadIds.push(meta.uploadId);
    return meta;
  }
  uploadsForLink(linkId: string): UploadMeta[] | null {
    this.prune();
    const link = [...this.links.values()].find(l => l.id === linkId);
    if (!link) return null;
    return link.uploadIds.flatMap(uploadId => {
      const f = this.files.get(uploadId);
      return f ? [{ uploadId, name: f.name, mime: f.mime, size: f.size, sha256: f.sha256 }] : [];
    });
  }
}
