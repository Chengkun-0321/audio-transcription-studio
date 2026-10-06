/**
 * 「下載到我的電腦」的發起者追蹤：這個瀏覽器發起的下載 job ID 存在 localStorage，
 * 只有發起者看得到進度、完成時由發起者的瀏覽器取走檔案（伺服器傳完即刪）。
 */
import { api } from "./api";

const KEY = "sonar.myTransfers";
/** localStorage 不可用（無痕、被封鎖）時退回記憶體，至少本分頁內可用 */
const memory = new Set<string>();

export function myTransfers(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(v)) return new Set([...memory, ...v.filter((x) => typeof x === "string")]);
  } catch {
    /* 讀不到就只用記憶體 */
  }
  return new Set(memory);
}

function save(ids: Set<string>) {
  try {
    localStorage.setItem(KEY, JSON.stringify([...ids]));
  } catch {
    /* 寫不進去就只留記憶體 */
  }
}

export function trackTransfer(jobId: string) {
  memory.add(jobId);
  save(myTransfers());
}

export function untrackTransfer(jobId: string) {
  memory.delete(jobId);
  const ids = myTransfers();
  ids.delete(jobId);
  save(ids);
}

/** 觸發瀏覽器存檔：回應帶 Content-Disposition: attachment，頁面不會跳走。 */
export function saveTransfer(jobId: string) {
  const a = document.createElement("a");
  a.href = api.transferFileUrl(jobId);
  document.body.appendChild(a);
  a.click();
  a.remove();
}
