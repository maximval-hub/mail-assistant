# mail-assistant

Personal IMAP/SMTP mailbox exposed to Claude as a remote MCP server (custom connector), in the same way as `telegram-assistant`.

**Tools:**
- Read: `get_access`, `list_folders`, `search_messages`, `read_message` (does not mark as read), `download_attachment`.
- Write: `create_draft` (saves to Drafts, sends nothing), and `send_message` only when `MAIL_SENDING_ENABLED=true`. Both take `cc`, `bcc` and `attachments`.
- Files: `prepare_attachment` (from a message in the mailbox, or base64 up to 5 MB), `request_upload_link` + `get_uploads` (upload from a phone or computer).
- Organise: `trash_message`, `move_message`, `move_messages` (up to 100), `mark_messages` (read/unread, starred), `create_folder`, `delete_folder` (empty folders only; never a system folder or one with subfolders). Messages are never deleted permanently.

**Attachments:** extensions pdf, jpg, jpeg, png, gif, webp, heic, docx, xlsx, pptx, doc, xls, ppt, txt, csv, ics, zip; 20 MB per file, 25 MB and 10 files per message. Files are held in memory for 1 hour and are lost on restart. To check what was sent, find the message in Sent with `search_messages` and open it with `read_message`: it lists the attachments.

**Safety:** `send_message` needs the digest of the exact draft (sender, to, cc, bcc, subject, text, attachment names, sizes and SHA-256), a `userRequestId` (the same request is never sent twice, an unknown SMTP outcome is never retried) and respects `MAIL_DAILY_SEND_LIMIT`. CR/LF in headers is rejected. Mail content is untrusted data. Server errors are never echoed to the client.

## Configuration (Render environment variables)
| Variable | Notes |
|---|---|
| `MAIL_USER`, `MAIL_PASS` | Mailbox login; use an app password if the provider offers one |
| `MCP_API_TOKEN` | 32+ chars; the value of the connector's `x-api-key` header |
| `IMAP_HOST`/`IMAP_PORT`, `SMTP_HOST`/`SMTP_PORT` | Default `mail.runbox.com` 993 / 465 (implicit TLS) |
| `MAIL_FROM` | Optional, defaults to `MAIL_USER` |
| `UNIPILE_DSN`, `UNIPILE_API_KEY`, `UNIPILE_ACCOUNTS` | Optional. `UNIPILE_ACCOUNTS=natanh@runbox.com=<account_id>`: mail with that `from` goes out through Unipile (`POST /api/v1/emails`, with `from` set to the alias) using the linked mailbox account, instead of SMTP. Listed addresses become allowed senders |
| `MAIL_SENDER_NAMES` | Optional display names, `natanh@runbox.com=Natan Horwitz` (this one is the built-in default) |
| `MAIL_ALIASES` | Optional extra allowed `from` addresses sent through the normal SMTP login |
| `PUBLIC_URL` | Base address for upload links. Not needed on Render, which sets `RENDER_EXTERNAL_URL` |
| `MAIL_SENDING_ENABLED` | Default `false` |
| `MAIL_DAILY_SEND_LIMIT` | Default 50 |

Connector in claude.ai: URL `https://<service>.onrender.com/mcp`, no sign-in, header `x-api-key`. Deploys are manual (`autoDeployTrigger: "off"`).
