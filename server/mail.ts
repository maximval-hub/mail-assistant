// Mail backend: IMAP for reading and drafts, SMTP for sending. One short-lived connection per call.
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser } from "mailparser";
import { randomUUID } from "node:crypto";
import type { StoredFile } from "./uploads";

export type UnipileConfig = { dsn: string; apiKey: string; accounts: Record<string, string> };
export type MailConfig = {
  user: string; pass: string; from: string;
  imapHost: string; imapPort: number; smtpHost: string; smtpPort: number;
  unipile?: UnipileConfig;
  /** Display names for alternative senders, keyed by lower-cased address. */
  senderNames?: Record<string, string>;
};

/** UNIPILE_ACCOUNTS="natanh@runbox.com=<unipile account_id>,other@x.y=<id>" -> { "natanh@runbox.com": "<id>" } (addresses lower-cased). */
export function parseUnipileAccounts(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (raw ?? "").split(",").map(x => x.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    const addr = part.slice(0, i).trim().toLowerCase(), id = part.slice(i + 1).trim();
    if (i < 1 || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(addr) || !/^[A-Za-z0-9_-]{4,100}$/.test(id)) throw Error("UNIPILE_ACCOUNTS must look like address=account_id,address=account_id");
    out[addr] = id;
  }
  return out;
}
/** MAIL_SENDER_NAMES="natanh@runbox.com=Natan Horwitz,other@x.y=Other Name"; the built-in default keeps natanh@ named without extra setup. */
export function parseSenderNames(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = { "natanh@runbox.com": "Natan Horwitz" };
  for (const part of (raw ?? "").split(",").map(x => x.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    const addr = part.slice(0, i).trim().toLowerCase(), name = part.slice(i + 1).trim();
    if (i < 1 || !addr.includes("@") || !name || name.length > 100 || /[\r\n\0<>"]/.test(name)) throw Error("MAIL_SENDER_NAMES must look like address=Display Name,address=Display Name");
    out[addr] = name;
  }
  return out;
}
const escapeHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export type Summary = {
  uid: number; folder: string; from: string; to: string; subject: string;
  date: string | null; seen: boolean; messageId: string | null;
};
export type SearchQuery = {
  folder: string; text?: string; from?: string; to?: string; subject?: string;
  since?: string; before?: string; unseen?: boolean; limit: number;
};
export type MessageBody = Summary & {
  cc: string; inReplyTo: string | null; references: string[]; text: string; truncated: boolean;
  attachments: { filename: string | null; contentType: string; size: number }[];
};
export type Outgoing = { to: string[]; cc: string[]; subject: string; text: string; inReplyTo?: string; from?: string; bcc?: string[]; attachments?: StoredFile[] };
export type Folder = { path: string; specialUse: string | null; messages: number | null; unseen: number | null };

export interface MailBackend {
  folders(): Promise<Folder[]>;
  search(q: SearchQuery): Promise<{ total: number; messages: Summary[] }>;
  read(folder: string, uid: number, maxChars: number): Promise<MessageBody | null>;
  saveDraft(m: Outgoing): Promise<{ folder: string; uid: number | null }>;
  /** Moves one message to the Trash folder (never deletes permanently). null = message not found. */
  trash(folder: string, uid: number): Promise<{ trashFolder: string; uid: number | null } | null>;
  /** Moves one message to an existing folder. null = message not found. Throws UNKNOWN_FOLDER / SAME_FOLDER. */
  move(folder: string, uid: number, target: string): Promise<{ targetFolder: string; uid: number | null } | null>;
  /** One attachment by its position in read(). null = no such message or attachment. */
  attachment(folder: string, uid: number, index: number): Promise<{ name: string; mime: string; data: Buffer } | null>;
  /** Moves several messages in one connection. Reports which uids were not found. */
  moveMany(folder: string, uids: number[], target: string): Promise<{ targetFolder: string; moved: { uid: number; newUid: number | null }[]; notFound: number[] }>;
  setFlags(folder: string, uids: number[], f: { seen?: boolean; flagged?: boolean }): Promise<{ updated: number[]; notFound: number[] }>;
  createFolder(path: string): Promise<{ path: string; created: boolean }>;
  /** Deletes a folder only if it holds no messages and no subfolders and is not a system folder. null = no such folder. */
  deleteFolder(path: string): Promise<{ path: string } | null>;
  send(m: Outgoing): Promise<{ messageId: string; accepted: string[]; rejected: string[]; savedToSent: boolean; via?: string }>;
}

const addr = (a: any): string =>
  (a?.value ?? a ?? []).map((x: any) => (x.name ? `${x.name} <${x.address}>` : x.address)).filter(Boolean).join(", ");
const envAddr = (list: any[] | undefined) =>
  (list ?? []).map(x => (x.name ? `${x.name} <${x.address}>` : x.address)).filter(Boolean).join(", ");

function htmlToText(html: string) {
  return html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, "\n\n").trim();
}

export class ImapSmtpBackend implements MailBackend {
  constructor(private cfg: MailConfig) {}

  private async withImap<T>(fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = new ImapFlow({
      host: this.cfg.imapHost, port: this.cfg.imapPort, secure: true,
      auth: { user: this.cfg.user, pass: this.cfg.pass }, logger: false,
      socketTimeout: 30_000, greetingTimeout: 15_000, connectionTimeout: 15_000,
    });
    c.on("error", () => {});
    await c.connect();
    try { return await fn(c); } finally { try { await c.logout(); } catch { /* connection already gone */ } }
  }

  async folders(): Promise<Folder[]> {
    return this.withImap(async c => {
      const list = await c.list({ statusQuery: { messages: true, unseen: true } });
      return list.filter(f => !f.flags?.has("\\Noselect")).map(f => ({
        path: f.path, specialUse: f.specialUse ?? null,
        messages: f.status?.messages ?? null, unseen: f.status?.unseen ?? null,
      }));
    });
  }

  async search(q: SearchQuery) {
    return this.withImap(async c => {
      const lock = await c.getMailboxLock(q.folder, { readOnly: true });
      try {
        const query: any = {};
        if (q.text) query.text = q.text;
        if (q.from) query.from = q.from;
        if (q.to) query.to = q.to;
        if (q.subject) query.subject = q.subject;
        if (q.since) query.since = new Date(q.since);
        if (q.before) query.before = new Date(q.before);
        if (q.unseen) query.seen = false;
        const found = await c.search(Object.keys(query).length ? query : { all: true }, { uid: true });
        const uids = (found || []) as number[];
        const newest = uids.slice(-q.limit);
        const messages: Summary[] = [];
        if (newest.length) {
          for await (const m of c.fetch(newest, { uid: true, envelope: true, flags: true }, { uid: true })) {
            messages.push({
              uid: m.uid, folder: q.folder, from: envAddr(m.envelope?.from), to: envAddr(m.envelope?.to),
              subject: m.envelope?.subject ?? "", date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
              seen: m.flags?.has("\\Seen") ?? false, messageId: m.envelope?.messageId ?? null,
            });
          }
        }
        messages.sort((a, b) => b.uid - a.uid);
        return { total: uids.length, messages };
      } finally { lock.release(); }
    });
  }

  async read(folder: string, uid: number, maxChars: number): Promise<MessageBody | null> {
    return this.withImap(async c => {
      const lock = await c.getMailboxLock(folder, { readOnly: true }); // read-only: never sets \Seen
      try {
        const m = await c.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true });
        if (!m || !m.source) return null;
        const p = await simpleParser(m.source);
        const full = (p.text && p.text.trim()) || (typeof p.html === "string" ? htmlToText(p.html) : "");
        const refs = Array.isArray(p.references) ? p.references : p.references ? [p.references] : [];
        return {
          uid, folder, from: addr(p.from), to: addr(p.to), cc: addr(p.cc), subject: p.subject ?? "",
          date: p.date ? p.date.toISOString() : null, seen: m.flags?.has("\\Seen") ?? false,
          messageId: p.messageId ?? null, inReplyTo: p.inReplyTo ?? null, references: refs,
          text: full.slice(0, maxChars), truncated: full.length > maxChars,
          attachments: p.attachments.map(a => ({ filename: a.filename ?? null, contentType: a.contentType, size: a.size })),
        };
      } finally { lock.release(); }
    });
  }

  async attachment(folder: string, uid: number, index: number) {
    return this.withImap(async c => {
      const lock = await c.getMailboxLock(folder, { readOnly: true });
      try {
        const m = await c.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
        if (!m || !m.source) return null;
        const a = (await simpleParser(m.source)).attachments[index];
        return a ? { name: a.filename ?? `attachment-${index}`, mime: a.contentType, data: a.content } : null;
      } finally { lock.release(); }
    });
  }

  private async present(c: ImapFlow, uids: number[]) {
    const found = new Set(((await c.search({ uid: uids.join(",") }, { uid: true })) || []) as number[]);
    return { here: uids.filter(u => found.has(u)), notFound: uids.filter(u => !found.has(u)) };
  }

  async moveMany(folder: string, uids: number[], target: string) {
    return this.withImap(async c => {
      const dest = (await c.list()).find(f => f.path === target && !f.flags?.has("\\Noselect"));
      if (!dest) throw new Error("UNKNOWN_FOLDER");
      if (dest.path === folder) throw new Error("SAME_FOLDER");
      const lock = await c.getMailboxLock(folder);
      try {
        const { here, notFound } = await this.present(c, uids);
        if (!here.length) return { targetFolder: dest.path, moved: [], notFound };
        const r = await c.messageMove(here.join(","), dest.path, { uid: true });
        if (!r) throw new Error("MOVE_FAILED");
        return { targetFolder: dest.path, moved: here.map(uid => ({ uid, newUid: r.uidMap?.get(uid) ?? null })), notFound };
      } finally { lock.release(); }
    });
  }

  async setFlags(folder: string, uids: number[], f: { seen?: boolean; flagged?: boolean }) {
    return this.withImap(async c => {
      const lock = await c.getMailboxLock(folder);
      try {
        const { here, notFound } = await this.present(c, uids);
        if (here.length) {
          for (const [flag, on] of [["\\Seen", f.seen], ["\\Flagged", f.flagged]] as const) {
            if (on === undefined) continue;
            const ok = on ? await c.messageFlagsAdd(here.join(","), [flag], { uid: true }) : await c.messageFlagsRemove(here.join(","), [flag], { uid: true });
            if (!ok) throw new Error("FLAG_UPDATE_FAILED");
          }
        }
        return { updated: here, notFound };
      } finally { lock.release(); }
    });
  }

  async createFolder(path: string) {
    return this.withImap(async c => {
      const r = await c.mailboxCreate(path);
      return { path: r.path, created: !!r.created };
    });
  }

  async deleteFolder(path: string) {
    return this.withImap(async c => {
      const list = await c.list();
      const f = list.find(x => x.path === path);
      if (!f) return null;
      const system = ["inbox", "sent", "sent items", "sent messages", "drafts", "draft", "trash", "deleted items", "deleted messages", "deleted", "archive", "spam", "junk"];
      if (f.specialUse || system.includes(f.path.toLowerCase())) throw new Error("SYSTEM_FOLDER");
      if (list.some(x => x.path.startsWith(f.path + f.delimiter))) throw new Error("FOLDER_HAS_SUBFOLDERS");
      // Ask the server for this folder's count now; if it cannot say, do not delete.
      const status = await c.status(f.path, { messages: true }).catch(() => null);
      if (!status || typeof status.messages !== "number") throw new Error("FOLDER_STATUS_UNKNOWN");
      if (status.messages > 0) throw new Error("FOLDER_NOT_EMPTY");
      await c.mailboxDelete(f.path);
      return { path: f.path };
    });
  }

  private mailOptions(m: Outgoing, messageId: string) {
    return {
      from: m.from ? (this.cfg.senderNames?.[m.from] ? { name: this.cfg.senderNames[m.from], address: m.from } : m.from) : this.cfg.from, to: m.to, cc: m.cc.length ? m.cc : undefined, subject: m.subject, text: m.text,
      messageId, date: new Date(),
      ...(m.bcc?.length ? { bcc: m.bcc } : {}),
      ...(m.attachments?.length ? { attachments: m.attachments.map(a => ({ filename: a.name, content: a.data, contentType: a.mime })) } : {}),
      ...(m.inReplyTo ? { inReplyTo: m.inReplyTo, references: m.inReplyTo } : {}),
    };
  }
  private raw(opts: any): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const node = new MailComposer(opts).compile();
      (node as any).keepBcc = true; // the owner's Drafts/Sent copy keeps Bcc
      node.build((e: Error | null, b: Buffer) => (e ? reject(e) : resolve(b)));
    });
  }
  private newMessageId(from: string = this.cfg.from) {
    const domain = from.match(/@([^>\s]+)/)?.[1] ?? "localhost";
    return `<${randomUUID()}@${domain}>`;
  }
  private async folderBySpecialUse(c: ImapFlow, use: string, fallback: string[]) {
    const list = await c.list();
    return list.find(f => f.specialUse === use)?.path
      ?? list.find(f => fallback.includes(f.path.toLowerCase()))?.path ?? null;
  }

  async saveDraft(m: Outgoing) {
    const raw = await this.raw(this.mailOptions(m, this.newMessageId(m.from)));
    return this.withImap(async c => {
      const folder = await this.folderBySpecialUse(c, "\\Drafts", ["drafts", "draft"]);
      if (!folder) throw new Error("NO_DRAFTS_FOLDER");
      const r = await c.append(folder, raw, ["\\Draft", "\\Seen"]);
      return { folder, uid: r && typeof r === "object" && "uid" in r ? (r.uid as number) : null };
    });
  }

  async trash(folder: string, uid: number) {
    return this.withImap(async c => {
      const trashFolder = await this.folderBySpecialUse(c, "\\Trash", ["trash", "deleted items", "deleted messages", "deleted"]);
      if (!trashFolder) throw new Error("NO_TRASH_FOLDER");
      if (trashFolder.toLowerCase() === folder.toLowerCase()) throw new Error("ALREADY_IN_TRASH");
      const lock = await c.getMailboxLock(folder);
      try {
        const r = await c.messageMove(String(uid), trashFolder, { uid: true });
        if (!r) return null;
        return { trashFolder, uid: r.uidMap?.get(uid) ?? null };
      } finally { lock.release(); }
    });
  }

  async move(folder: string, uid: number, target: string) {
    return this.withImap(async c => {
      const list = await c.list();
      const dest = list.find(f => f.path === target && !f.flags?.has("\\Noselect"));
      if (!dest) throw new Error("UNKNOWN_FOLDER");
      if (dest.path === folder) throw new Error("SAME_FOLDER");
      const lock = await c.getMailboxLock(folder);
      try {
        const r = await c.messageMove(String(uid), dest.path, { uid: true });
        if (!r) return null;
        return { targetFolder: dest.path, uid: r.uidMap?.get(uid) ?? null };
      } finally { lock.release(); }
    });
  }

  /** Sends through a Unipile-linked account. Unipile files the copy in that account's own Sent folder. */
  private async sendViaUnipile(m: Outgoing, accountId: string) {
    const u = this.cfg.unipile!;
    const base = /^https?:\/\//.test(u.dsn) ? u.dsn : `https://${u.dsn}`;
    const person = (identifier: string) => ({ identifier });
    const from = m.from ? { identifier: m.from, ...(this.cfg.senderNames?.[m.from] ? { display_name: this.cfg.senderNames[m.from] } : {}) } : undefined;
    const people = {
      ...(from ? { from } : {}), to: m.to.map(person), ...(m.cc.length ? { cc: m.cc.map(person) } : {}),
      ...(m.bcc?.length ? { bcc: m.bcc.map(person) } : {}),
    };
    const html = `<div style="white-space:pre-wrap">${escapeHtml(m.text)}</div>`;
    const headers: Record<string, string> = { "X-API-KEY": u.apiKey, Accept: "application/json" };
    let payload: string | FormData;
    if (m.attachments?.length) {
      // fetch sets the multipart Content-Type itself, including the boundary.
      payload = new FormData();
      payload.append("account_id", accountId);
      payload.append("subject", m.subject);
      payload.append("body", html);
      for (const [k, v] of Object.entries(people)) payload.append(k, JSON.stringify(v));
      for (const a of m.attachments) payload.append("attachments", new Blob([new Uint8Array(a.data)], { type: a.mime }), a.name);
    } else {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify({ account_id: accountId, ...people, subject: m.subject, body: html });
    }
    const r = await fetch(`${base.replace(/\/+$/, "")}/api/v1/emails`, {
      method: "POST", signal: AbortSignal.timeout(m.attachments?.length ? 120_000 : 30_000), headers, body: payload,
    });
    if (!r.ok) {
      // Status and Unipile's error text only (no keys, no message content), so a failed send can be diagnosed from the Render logs.
      const detail = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      console.error(`Unipile send failed: HTTP ${r.status} ${detail}`);
      throw new Error(`UNIPILE_${r.status}`);
    }
    const j: any = await r.json().catch(() => ({}));
    return { messageId: String(j.provider_id ?? j.email_id ?? j.tracking_id ?? j.id ?? ""), accepted: [...m.to, ...m.cc, ...(m.bcc ?? [])], rejected: [] as string[], savedToSent: false, via: "unipile" };
  }

  async send(m: Outgoing) {
    const accountId = m.from && this.cfg.unipile?.accounts[m.from.toLowerCase()];
    if (accountId) return this.sendViaUnipile(m, accountId);
    const messageId = this.newMessageId(m.from);
    const opts = this.mailOptions(m, messageId);
    const transport = nodemailer.createTransport({
      host: this.cfg.smtpHost, port: this.cfg.smtpPort, secure: this.cfg.smtpPort === 465,
      auth: { user: this.cfg.user, pass: this.cfg.pass }, connectionTimeout: 15_000, socketTimeout: m.attachments?.length ? 120_000 : 30_000,
    });
    const info = await transport.sendMail(opts);
    // The message has left. Failing to file the Sent copy must never look like a failed send.
    let savedToSent = false;
    try {
      const raw = await this.raw(opts);
      await this.withImap(async c => {
        const folder = await this.folderBySpecialUse(c, "\\Sent", ["sent", "sent items", "sent messages"]);
        if (folder) { await c.append(folder, raw, ["\\Seen"]); savedToSent = true; }
      });
    } catch { /* keep savedToSent=false */ }
    return {
      messageId: info.messageId || messageId,
      accepted: (info.accepted as any[]).map(String), rejected: (info.rejected as any[]).map(String), savedToSent, via: "smtp",
    };
  }
}
