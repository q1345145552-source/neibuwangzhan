import { orderFileResponse } from "@/lib/order-entry-access";
import { canAccessCompanyArchive } from "@/lib/company-archive-access";
import { getDb } from "@/lib/db";
import { isClientFileVisible } from "@/lib/client-scope";
import { NextRequest, NextResponse } from "next/server";
import { readFile } from "fs/promises";
import path from "path";
import os from "os";
import { existsSync } from "fs";
import { verifyToken } from "@/lib/auth";
import { uploadsDir } from "@/lib/uploads";

const PROJECT_UPLOADS = uploadsDir;
const TMP_UPLOADS = path.join(os.tmpdir(), "xiangtai-uploads");

function findFile(safeName: string): string | null {
  for (const dir of [PROJECT_UPLOADS, TMP_UPLOADS]) {
    const fp = path.join(dir, safeName);
    if (existsSync(fp)) return fp;
  }
  return null;
}

const MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif",
  ".heic": "image/heic", ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  // 客户站同步来的文字资料存成 .txt；客户站也允许传 .csv（2026-10-03 资料打通）
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ filename: string }> }
) {
  // 浏览器直接导航（<img>/<a target=_blank>）无法带 Authorization header，
  // 所以除了 header 之外也接受 ?token= 查询参数
  const authHeader = req.headers.get("Authorization");
  const headerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const queryToken = req.nextUrl.searchParams.get("token");
  const token = headerToken || queryToken;
  const auth = token ? await verifyToken(token) : null;
  if (!auth) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }

  const { filename } = await params;
  const safeName = path.basename(filename);
  const denied = orderFileResponse(getDb(), auth, safeName);
  if (denied) return denied;
  if(getDb().prepare("SELECT 1 FROM deleted_company_archive_files WHERE filename=?").get(safeName))return NextResponse.json({error:"文件已删除"},{status:404});
  const archiveFile=getDb().prepare("SELECT f.archive_id,f.deleted_at,u.original_name FROM company_archive_files f JOIN file_uploads u ON u.filename=f.filename WHERE f.filename=?").get(safeName) as {archive_id:number;deleted_at:string;original_name:string}|undefined;
  if(archiveFile&&(archiveFile.deleted_at||!canAccessCompanyArchive(getDb(),auth,archiveFile.archive_id)))return NextResponse.json({error:"文件不存在或无权查看"},{status:404});
  if (auth.role === "client" && !isClientFileVisible(auth.id, auth.name, safeName)) {
    return NextResponse.json({ error: "无权限" }, { status: 403 });
  }
  const personal = getDb().prepare("SELECT owner_id FROM personal_files WHERE filename = ?").get(safeName) as { owner_id: number } | undefined;
  if (personal && personal.owner_id !== auth.id) return NextResponse.json({error:"无权限"},{status:403});
  const filePath = findFile(safeName);

  if (!filePath) {
    return NextResponse.json({ error: "文件不存在" }, { status: 404 });
  }

  try {
    const buffer = await readFile(filePath);
    const ext = path.extname(safeName).toLowerCase();
    const contentType = MIME_MAP[ext] || "application/octet-stream";
    return new NextResponse(buffer, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, no-store",
        "Vary": "Authorization",
        ...(archiveFile&&req.nextUrl.searchParams.get("download")==="1"?{"Content-Disposition":`attachment; filename="company-file${path.extname(safeName)}"; filename*=UTF-8''${encodeURIComponent(archiveFile.original_name||safeName)}`}:{})

      },
    });
  } catch {
    return NextResponse.json({ error: "读取文件失败" }, { status: 500 });
  }
}
