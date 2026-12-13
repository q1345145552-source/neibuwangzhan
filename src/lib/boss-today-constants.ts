/** 浏览器与服务端共用的展示阈值，不引入数据库聚合。 */
export const STUCK_DAYS = 7;          // 当前步骤超过这么多天没动静算卡住
export const ISSUE_STUCK_DAYS = 3;    // 工单超过这么多天还没解决算卡住
export const STALE_TODO_DAYS = 14;    // 待办超过这么多天算拖了很久

export const DONE_NOT_CLOSED_DAYS = 3; // 步骤全部办完、订单还没结单超过这么多天
export const COMPLETED_TODO_DAYS = 7;  // 员工完成你派的待办，最近这么多天内的拿出来给你确认

