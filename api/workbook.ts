import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { get, put } from "@vercel/blob";
import { read, utils } from "xlsx";
import { defaultWorkbook, workbookEndpoint, workbookLimit, workbookType } from "../src/lib/workbook.ts";

const blobPath = "defect-analyzer/current-workbook";
const cookieName = "defect_admin";
const sessionSeconds = 3600;
const noCache = { "Cache-Control": "no-store" };

function storageConfigured() {
  return Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
}

function json(body: object, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...noCache, ...headers } });
}

function equal(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

function sign(expires: string, secret: string, username: string, password: string) {
  return createHmac("sha256", secret).update(JSON.stringify([expires, username, password])).digest("base64url");
}

function sessionCookie(value: string, maxAge: number, url: URL) {
  const secure = url.protocol === "https:" || process.env.VERCEL_ENV === "production" ? "; Secure" : "";
  return `${cookieName}=${value}; Path=${workbookEndpoint}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function fallback() {
  return new Response(null, { status: 302, headers: { ...noCache, Location: defaultWorkbook.path } });
}

async function currentWorkbook() {
  if (!storageConfigured()) return fallback();
  const object = await get(blobPath, { access: "private", useCache: false });
  if (!object) return fallback();
  if (object.statusCode !== 200) throw new Error("Workbook unavailable");
  const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer());
  const separator = bytes.indexOf(10);
  if (separator < 1 || separator > 1200 || separator === bytes.length - 1) throw new Error("Invalid workbook metadata");
  const filename = new TextDecoder().decode(bytes.subarray(0, separator));
  return new Response(bytes.subarray(separator + 1), { headers: {
    ...noCache,
    "Content-Type": workbookType,
    "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
    "X-Workbook-Filename": filename,
    "X-Content-Type-Options": "nosniff",
  } });
}

function validWorkbook(bytes: ArrayBuffer) {
  const signature = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  if (signature.join() !== "80,75,3,4") return false;
  try {
    const book = read(bytes, { type: "array", sheets: 0 });
    const sheet = book.Sheets[book.SheetNames[0]];
    const rows = utils.sheet_to_json<unknown[]>(sheet, { header: 1, range: 6, blankrows: true });
    const index = rows[0]?.findIndex((header) => /부적합증상|Symptom/.test(String(header).replace(/\s+/g, ""))) ?? -1;
    return index >= 0 && rows.slice(1).some((row) => String(row[index] ?? "").trim());
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && !url.searchParams.has("session")) return await currentWorkbook();
      const username = process.env.ADMIN_USERNAME || "admin";
      const password = process.env.ADMIN_PASSWORD;
      const secret = process.env.ADMIN_SESSION_SECRET;
      if (!password || !secret || secret.length < 32) return json({ error: "관리자 서버 설정이 필요합니다." }, 503);
      if (request.method !== "GET" && request.headers.get("origin") !== url.origin) {
        return json({ error: "요청 출처를 확인할 수 없습니다." }, 403);
      }

      const now = Math.floor(Date.now() / 1000);
      if (request.method === "POST") {
        const form = await request.json().catch(() => null);
        if (typeof form?.username !== "string" || typeof form?.password !== "string" ||
          !equal(form.username, username) || !equal(form.password, password)) {
          return json({ error: "아이디 또는 비밀번호를 확인해 주세요." }, 401);
        }
        const expires = String(now + sessionSeconds);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(`${expires}.${sign(expires, secret, username, password)}`, sessionSeconds, url) });
      }

      if (request.method === "DELETE") {
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0, url) });
      }

      const session = request.headers.get("cookie")?.split(/;\s*/).find((item) => item.startsWith(`${cookieName}=`));
      const [expires, signature] = session?.slice(cookieName.length + 1).split(".") ?? [];
      if (!expires || !signature || !/^\d+$/.test(expires) || Number(expires) <= now ||
        !equal(signature, sign(expires, secret, username, password))) {
        return json({ error: "관리자 로그인이 필요합니다." }, 401);
      }
      if (request.method === "GET") return json({ ok: true });
      if (request.method !== "PUT") return json({ error: "지원하지 않는 요청입니다." }, 405);
      if (!storageConfigured()) return json({ error: "엑셀 저장소 연결이 필요합니다." }, 503);

      let filename: string;
      try { filename = decodeURIComponent(request.headers.get("x-workbook-filename") ?? ""); }
      catch { return json({ error: "파일 이름을 읽을 수 없습니다." }, 400); }
      if (!/^[^\\/\u0000-\u001f\u007f]{1,180}\.xlsx$/i.test(filename)) {
        return json({ error: ".xlsx 파일을 선택해 주세요." }, 400);
      }
      if (Number(request.headers.get("content-length")) > workbookLimit) return json({ error: "4.4 MB 이하의 파일을 선택해 주세요." }, 413);
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > workbookLimit) return json({ error: "4.4 MB 이하의 파일을 선택해 주세요." }, 413);
      if (!validWorkbook(bytes)) return json({ error: "첫 번째 시트의 7행에 부적합 증상 열과 분석할 기록이 있는지 확인해 주세요." }, 422);

      const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      if (encoded.length > 1200) return json({ error: "파일 이름이 너무 깁니다." }, 400);
      // Keep the original filename and workbook bytes in the same atomic write.
      await put(blobPath, new Blob([`${encoded}\n`, bytes]), { access: "private", allowOverwrite: true });
      return json({ ok: true, filename });
    } catch {
      return json({ error: "파일을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 500);
    }
  },
};
