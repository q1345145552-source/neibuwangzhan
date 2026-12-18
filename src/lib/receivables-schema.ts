import type Database from "better-sqlite3";

/**
 * 尾款没收齐提醒（第41轮）用到的两张新表。只加新表和触发器，不动 orders 的列。
 *
 * order_completions：订单「什么时候完成的」。orders 没有完成时间列，步骤的 completed_at 也不可靠
 * （对已完成的步骤再点一次完成会刷新成现在；老数据可能是空），所以从这一轮起单独记：
 * 订单状态从别的状态变成「已完成」那一刻，由 orders 上的触发器写入（重新完成的，记最近一次）。
 * 用触发器而不是在每个接口里写：现在把状态改成已完成的入口（步骤接口按步骤算出已完成、订单接口「恢复」按步骤算出已完成）
 * 和以后新加的入口都会自动记上，不会漏。只认 UPDATE；直接 INSERT 成已完成的（导入/测试造数据）不算有可靠完成时间。
 *
 * receivable_settlements：管理员把老订单标成「已收齐/不用再收」的记录，只增不删，触发器挡住改和删。
 * 不加外键：管理员删订单时不能被这张表挡住。
 */
export function ensureReceivablesSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_completions (
      order_id TEXT PRIMARY KEY,
      completed_at TEXT NOT NULL
    );
    DROP TRIGGER IF EXISTS orders_record_completion;
    CREATE TRIGGER orders_record_completion AFTER UPDATE OF status ON orders
    WHEN NEW.status = '已完成' AND OLD.status IS NOT '已完成'
    BEGIN
      INSERT OR REPLACE INTO order_completions(order_id, completed_at)
      VALUES (NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
    END;

    CREATE TABLE IF NOT EXISTS receivable_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('已收齐','不用再收')),
      reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
      actor_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_receivable_settlements_order ON receivable_settlements(order_id, id);
    DROP TRIGGER IF EXISTS receivable_settlements_no_update;
    DROP TRIGGER IF EXISTS receivable_settlements_no_delete;
    CREATE TRIGGER receivable_settlements_no_update BEFORE UPDATE ON receivable_settlements
    BEGIN SELECT RAISE(ABORT, '收款标记记录不能修改'); END;
    CREATE TRIGGER receivable_settlements_no_delete BEFORE DELETE ON receivable_settlements
    BEGIN SELECT RAISE(ABORT, '收款标记记录不能删除'); END;
  `);
}
