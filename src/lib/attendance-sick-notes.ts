import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { getDb } from "@/lib/db";
import { uploadsDir } from "@/lib/uploads";

type SickLeave = {
  employee_name: string; start_date: string; end_date: string; images: string | null;
  institution: string | null; cert_number: string | null; review_status: string | null;
  photo1: string | null; photo2: string | null; photo3: string | null; photo4: string | null;
};
export type ExportFile = { name: string; data: Buffer };
const exportableExtension = /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?|pdf)$/i;

// 只接受上传生成的文件名或本站文件接口路径，不将不安全路径 basename 后再读取。
function photoName(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value.startsWith("/api/files/") ? value.slice(11).split(/[?#]/)[0] : value);
    if (!decoded || decoded.includes("..") || /[\\/:%?"<>|\x00-\x1f\x7f]/.test(decoded)) return null;
    return decoded;
  } catch { return null; }
}

async function readPhoto(name: string): Promise<Buffer | null> {
  for (const dir of [uploadsDir, path.join(os.tmpdir(), "xiangtai-uploads")]) {
    try {
      // 拒绝符号链接，避免看似在上传目录里的照片指向目录外。
      const file = await open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if ((await file.stat()).isFile()) return await file.readFile();
      } finally { await file.close(); }
    } catch { /* 旧目录回退或缺失文件均不阻断导出。 */ }
  }
  return null;
}

/** 只读本月有交集的已通过病假；不复用/修改考勤和工资的计算。 */
export async function attendanceSickNotes(db: ReturnType<typeof getDb>, from: string, to: string) {
  const leaves = db.prepare(`
    SELECT l.employee_name, l.start_date, l.end_date, l.images,
      p.institution, p.cert_number, p.review_status, p.photo1, p.photo2, p.photo3, p.photo4
    FROM leave_requests l LEFT JOIN leave_medical_proofs p ON p.leave_id = l.id
    WHERE l.status = '已通过' AND l.leave_type = '病假' AND l.start_date <= ? AND l.end_date >= ?
    ORDER BY l.employee_name, l.start_date, l.id
  `).all(to, from) as SickLeave[];
  const files: ExportFile[] = [];
  const rows: (string | number)[][] = [["员工", "开始日期", "结束日期", "本月病假天数", "医院", "证明编号", "核查状态", "照片张数", "照片文件名"]];
  const bySource = new Map<string, string | null>();
  const byContent = new Map<string, string>();
  const sequences = new Map<string, number>();
  for (const leave of leaves) {
    let images: unknown = [];
    try { images = JSON.parse(leave.images || "[]"); } catch { /* 历史损坏字段按空数组处理。 */ }
    const sources = [...(Array.isArray(images) ? images : []), leave.photo1, leave.photo2, leave.photo3, leave.photo4];
    const names = new Set<string>();
    const missing = new Set<string>();
    const unsupported = new Set<string>();
    for (const source of sources) {
      if (typeof source !== "string" || !source) continue;
      const sourceName = photoName(source);
      if (!sourceName) { missing.add("文件缺失（无效图片路径）"); continue; }
      if (!exportableExtension.test(sourceName)) {
        unsupported.add(`其他格式未导出（${sourceName}）`);
        continue;
      }
      if (!bySource.has(sourceName)) {
        const data = await readPhoto(sourceName);
        let exportedName: string | null = null;
        if (data) {
          const hash = createHash("sha256").update(data).digest("hex");
          exportedName = byContent.get(hash) || null;
          if (!exportedName) {
            const safeEmployee = leave.employee_name.replace(/[\\/:*?"<>|.\x00-\x1f\x7f]/g, "_").trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, "") || "员工";
            const safeDate = leave.start_date.replace(/[^0-9-]/g, "_");
            const base = `${safeEmployee}_${safeDate}`;
            const sequence = (sequences.get(base) || 0) + 1;
            sequences.set(base, sequence);
            exportedName = `${base}_${sequence}${path.extname(sourceName)}`;
            files.push({ name: `病假条/${exportedName}`, data });
            byContent.set(hash, exportedName);
          }
        }
        bySource.set(sourceName, exportedName);
      }
      const exportedName = bySource.get(sourceName);
      if (exportedName) names.add(exportedName);
      else missing.add(`文件缺失（${sourceName}）`);
    }
    const start = leave.start_date > from ? leave.start_date : from;
    const end = leave.end_date < to ? leave.end_date : to;
    const days = Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
    rows.push([leave.employee_name, leave.start_date, leave.end_date, days,
      leave.institution || "", leave.cert_number || "", leave.review_status || "",
      names.size, [...names, ...missing, ...unsupported].join("；") || "未提交"]);
  }
  return { rows, files };
}

/** ZIP STORE：原字节不转码；本地头和中央目录均设置 UTF-8 标志（bit 11）。 */
export function sickNotesZip(files: ExportFile[]): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    let crc = 0xffffffff;
    for (const byte of file.data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0x21, 12); // 1980-01-01，合法且可重现的 DOS 日期。
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(file.data.length, 18);
    header.writeUInt32LE(file.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, file.data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x800, 8);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(file.data.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    if (file.name.endsWith("/")) entry.writeUInt32LE(0x10, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += header.length + name.length + file.data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
