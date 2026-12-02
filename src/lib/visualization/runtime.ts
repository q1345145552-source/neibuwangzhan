import path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { jwtVerify } from 'jose';
import { currentActor } from './auth';
import { readOnlyReader, type SelectConnection } from './readonly';
import type { OpenSession } from './handler';
/** 不调用业务getDb/迁移；沿用只读连接，员工身份确认后才按需加载共用订单范围。 */
export const openSession: OpenSession = async request => {
  const header = request.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) return null;
  const secret = process.env.JWT_SECRET;
  // Fail closed instead of copying the legacy development fallback secret.
  if (!secret) throw new Error('AUTH_CONFIG_UNAVAILABLE');
  let payload: Record<string, unknown>;
  try { payload = (await jwtVerify(header.slice(7), new TextEncoder().encode(secret), { algorithms: ['HS256'] })).payload; }
  catch { return null; }
  if (!Number.isInteger(payload.id) || !Number.isInteger(payload.authVersion)) return null;
  const { default: Database } = await import('better-sqlite3');
  const root = path.resolve(process.env.INTERNAL_APP_ROOT || process.cwd());
  const filename = path.resolve(root, process.env.DB_PATH || 'data.db');
  // Implementation only. Never opened against real or temporary SQLite in validation.
  const connection = new Database(filename, { readonly: true, fileMustExist: true }) as unknown as SelectConnection;
  try {
    const reader = readOnlyReader(connection);
    const actor = currentActor(payload, reader);
    // 老板 2026 年 12 月 2 日定：员工交付看板必须使用第11轮共用订单范围。
    // 只在员工会话按需加载，不调用业务getDb，不执行迁移，仍使用原只读连接。
    const scopedReader = actor?.role === 'employee'
      ? (await import('./order-reader')).visibleOrderReader(connection as unknown as DatabaseType.Database, reader, actor)
      : reader;
    return { actor, reader: scopedReader, close: () => connection.close() };
  } catch (error) { connection.close(); throw error; }
};
