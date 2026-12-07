import { useEffect, useState, type FormEvent } from "react";
import { workbookEndpoint, workbookLimit, workbookType } from "@/src/lib/workbook";

export function AdminPage() {
  const [authenticated, setAuthenticated] = useState(false);
  const [busy, setBusy] = useState(true);
  const [localPreview, setLocalPreview] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${workbookEndpoint}?session`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const data = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (import.meta.env.DEV && !data) {
          setLocalPreview(true);
        } else if (response.ok && data?.ok) {
          setAuthenticated(true);
        } else if (response.status !== 401) {
          setError(data?.error || "관리자 서버에 연결하지 못했습니다.");
        }
      })
      .catch(() => { if (!controller.signal.aborted) setError("서버에 연결하지 못했습니다."); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, []);

  async function request(init: RequestInit) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch(workbookEndpoint, init);
      if (response.status === 401 && init.method === "PUT") setAuthenticated(false);
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok) throw new Error(data?.error || "관리자 서버에 연결하지 못했습니다.");
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "요청을 처리하지 못했습니다.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    if (await request({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.fromEntries(fields)) })) {
      form.reset();
      setAuthenticated(true);
    }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const file = new FormData(form).get("workbook");
    if (!(file instanceof File) || !/\.xlsx$/i.test(file.name) || !file.size || file.size > workbookLimit) {
      setMessage("");
      setError("4.4 MB 이하의 .xlsx 파일을 선택해 주세요.");
      return;
    }
    if (await request({ method: "PUT", headers: { "Content-Type": workbookType, "X-Workbook-Filename": encodeURIComponent(file.name) }, body: file })) {
      form.reset();
      setMessage(`${file.name} 파일로 교체했습니다.`);
    }
  }

  async function logout() {
    if (await request({ method: "DELETE" })) setAuthenticated(false);
  }

  return (
    <main className="dashboard-main mx-auto max-w-xl">
      <div className="dashboard-intro flex flex-wrap items-center justify-between gap-4">
        <h1>분석 파일 관리</h1>
        <a className="design-button outline" href="/">대시보드</a>
      </div>
      <section className="design-panel p-6" aria-busy={busy}>
        {localPreview ? (
          <div className="space-y-4">
            <p>이 로컬 화면은 분석 미리보기입니다. 기본 파일 교체는 운영 관리자 페이지에서 할 수 있습니다.</p>
            <a className="design-button primary" href="https://defect-analyzer.vercel.app/admin">운영 관리자 열기</a>
          </div>
        ) : authenticated ? (
          <form className="space-y-4" onSubmit={upload}>
            <p>새 파일은 대시보드의 기본 분석과 원본 다운로드에 사용됩니다. 사이트 방문자가 내려받을 수 있는 파일을 선택해 주세요.</p>
            <label className="grid gap-2">분석용 엑셀
              <input className="w-full rounded border p-2" name="workbook" type="file" accept=".xlsx" disabled={busy} required />
            </label>
            <div className="flex flex-wrap gap-2">
              <button className="design-button primary" disabled={busy}>{busy ? "처리 중…" : "기본 파일 교체"}</button>
              <button className="design-button outline" type="button" onClick={logout} disabled={busy}>로그아웃</button>
            </div>
          </form>
        ) : (
          <form className="space-y-4" onSubmit={login}>
            <label className="grid gap-2">아이디
              <input className="rounded border p-2" name="username" autoComplete="username" required disabled={busy} />
            </label>
            <label className="grid gap-2">비밀번호
              <input className="rounded border p-2" name="password" type="password" autoComplete="current-password" required disabled={busy} />
            </label>
            <button className="design-button primary" disabled={busy}>{busy ? "확인 중…" : "로그인"}</button>
          </form>
        )}
        {error && <p className="mt-4 error-message" role="alert">{error}</p>}
        {message && <p className="mt-4" role="status">{message}</p>}
      </section>
    </main>
  );
}
