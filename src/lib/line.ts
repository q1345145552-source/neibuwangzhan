import type Database from "better-sqlite3";
import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

/**
 * LINE 官方账号推送（2026-11）。
 * - 员工在「设置」里拿一个 6 位绑定码，发给公司 LINE 官方账号，webhook 收到后把 LINE userId 记到 line_links。
 * - 配置（channel secret / access token / 官方账号 ID / 总开关）存在 system_settings，由管理员在设置页填写，接口只回打码值。
 * - webhook 只认绑定码，其他消息一律不回复：这个官方账号可能同时在跟客户聊天，不能干扰。
 */

export const LINE_SETTING_KEYS = {
  enabled: "line_enabled",
  secret: "line_channel_secret",
  token: "line_channel_access_token",
  oaId: "line_oa_id",
  appUrl: "line_app_url",
} as const;
export const DEFAULT_APP_URL = "https://xiangtai.store";
const BIND_CODE_TTL_MIN = 30;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉 0/O、1/I 这类容易看错的
export const BIND_CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

export function ensureLineSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS line_links (
      employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
      line_user_id TEXT NOT NULL UNIQUE,
      bound_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS line_bind_codes (
      code TEXT PRIMARY KEY,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS line_push_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER,
      kind TEXT NOT NULL,
      ok INTEGER NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_line_push_log_created ON line_push_log(created_at);
  `);
}

function setting(db: Database.Database, key: string): string {
  const row = db.prepare("SELECT value FROM system_settings WHERE key=?").get(key) as { value: string } | undefined;
  return (row?.value || "").trim();
}
export function setLineSetting(db: Database.Database, key: string, value: string) {
  db.prepare("INSERT INTO system_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}

export interface LineConfig { enabled: boolean; secret: string; token: string; oaId: string; appUrl: string }
export function lineConfig(db: Database.Database): LineConfig {
  return {
    enabled: setting(db, LINE_SETTING_KEYS.enabled) === "1",
    secret: setting(db, LINE_SETTING_KEYS.secret),
    token: setting(db, LINE_SETTING_KEYS.token),
    oaId: setting(db, LINE_SETTING_KEYS.oaId),
    appUrl: (setting(db, LINE_SETTING_KEYS.appUrl) || DEFAULT_APP_URL).replace(/\/+$/, ""),
  };
}
/** 能主动推送：开关打开且 token 已填 */
export function lineReady(cfg: LineConfig): boolean {
  return cfg.enabled && !!cfg.token;
}
export function addFriendUrl(oaId: string): string {
  const id = oaId.trim();
  return id ? `https://line.me/R/ti/p/${encodeURIComponent(id.startsWith("@") ? id : "@" + id)}` : "";
}

/** LINE webhook 签名：base64(HMAC-SHA256(channelSecret, 原始请求体))，常量时间比较 */
export function verifyLineSignature(secret: string, rawBody: string, signature: string | null): boolean {
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  let given: Buffer;
  try { given = Buffer.from(signature, "base64"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** 给员工生成新的绑定码（作废他之前没用的码），30 分钟有效 */
export function createBindCode(db: Database.Database, employeeId: number): { code: string; expires_at: string } {
  return db.transaction(() => {
    db.prepare("DELETE FROM line_bind_codes WHERE employee_id=? OR expires_at < datetime('now')").run(employeeId);
    for (let attempt = 0; attempt < 10; attempt++) {
      const code = Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
      const saved = db.prepare(`INSERT OR IGNORE INTO line_bind_codes(code,employee_id,expires_at) VALUES (?,?,datetime('now','+${BIND_CODE_TTL_MIN} minutes'))`).run(code, employeeId);
      if (saved.changes) return db.prepare("SELECT code, expires_at FROM line_bind_codes WHERE code=?").get(code) as { code: string; expires_at: string };
    }
    throw new Error("生成绑定码失败，请重试");
  })();
}

/** 用绑定码把 LINE 账号绑到员工；一个 LINE 账号只绑一个员工，一个员工只绑一个 LINE（新的覆盖旧的）。 */
export function consumeBindCode(db: Database.Database, rawCode: string, lineUserId: string): { name: string } | null {
  const code = rawCode.trim().toUpperCase();
  if (!BIND_CODE_RE.test(code) || !lineUserId) return null;
  return db.transaction(() => {
    const row = db.prepare(`SELECT c.employee_id, e.name FROM line_bind_codes c JOIN employees e ON e.id=c.employee_id
      WHERE c.code=? AND c.expires_at >= datetime('now') AND e.status NOT IN ('离职')`).get(code) as { employee_id: number; name: string } | undefined;
    if (!row) return null;
    db.prepare("DELETE FROM line_bind_codes WHERE code=?").run(code);
    db.prepare("DELETE FROM line_links WHERE line_user_id=? OR employee_id=?").run(lineUserId, row.employee_id);
    db.prepare("INSERT INTO line_links(employee_id,line_user_id) VALUES (?,?)").run(row.employee_id, lineUserId);
    return { name: row.name };
  })();
}

export function unlinkByLineUser(db: Database.Database, lineUserId: string) {
  db.prepare("DELETE FROM line_links WHERE line_user_id=?").run(lineUserId);
}

/** 在岗且已绑定的人：name -> {id, userId}。离职、停薪留职的不推。 */
export function boundStaff(db: Database.Database): Map<string, { id: number; userId: string; role: string }> {
  const rows = db.prepare(`SELECT e.id, e.name, e.role, l.line_user_id FROM line_links l JOIN employees e ON e.id=l.employee_id
    WHERE e.status NOT IN ('离职','停薪留职') AND e.role IN ('admin','employee') AND e.name<>''`).all() as { id: number; name: string; role: string; line_user_id: string }[];
  return new Map(rows.map(r => [r.name, { id: r.id, userId: r.line_user_id, role: r.role }]));
}

// ── 调 LINE Messaging API ────────────────────────────────────────────────
const LINE_API = "https://api.line.me/v2/bot/message";
const MAX_TEXT = 4900; // LINE 单条文字上限 5000

async function callLine(token: string, path: "push" | "reply", body: unknown): Promise<{ ok: boolean; error: string }> {
  try {
    const res = await fetch(`${LINE_API}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true, error: "" };
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return { ok: false, error: `HTTP ${res.status} ${text}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
const textMessage = (text: string) => ({ type: "text", text: text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + "…" : text });

/** 主动推送一条文字；每次都记 line_push_log（不记正文，只记结果）。 */
export async function pushLine(db: Database.Database, cfg: LineConfig, to: { id: number; userId: string }, kind: string, text: string) {
  const result = await callLine(cfg.token, "push", { to: to.userId, messages: [textMessage(text)] });
  db.prepare("INSERT INTO line_push_log(employee_id,kind,ok,error) VALUES (?,?,?,?)").run(to.id, kind, result.ok ? 1 : 0, result.error);
  return result;
}
/** 回复 webhook 事件（回复不占推送额度） */
export function replyLine(cfg: LineConfig, replyToken: string, text: string) {
  return callLine(cfg.token, "reply", { replyToken, messages: [textMessage(text)] });
}
