/** 现有闲置口径：订单更新/创建、当前步骤开始、订单步骤完成、备注。
 * 默认保留「卡住的事」的整单备注口径；升级只认当前步骤的新备注。
 * 调用查询须使用 o（订单）、s（当前步骤）别名；返回 UTC julianday。
 */
export function orderStepActivitySql(stepNotesOnly = false): string {
  return `MAX(
    COALESCE(julianday(o.updated_at),0), COALESCE(julianday(o.created_at),0),
    COALESCE(julianday(s.started_at),0),
    COALESCE((SELECT MAX(julianday(x.completed_at)) FROM order_steps x WHERE x.order_id=o.id),0),
    COALESCE((SELECT MAX(julianday(n.created_at)) FROM step_notes n WHERE n.order_id=o.id${stepNotesOnly ? " AND n.step_id=s.id" : ""}),0)
  )`;
}
