/**
 * 全域狀態：toast 通知 + 進行中任務輪詢。
 *
 * 輪詢策略：有進行中任務時每 2 秒抓 /api/jobs?active=true，閒置時放慢到 10 秒；
 * 分頁在背景時完全暫停，回到前景立即補抓一次。
 * 任務從 active 集合消失（完成/失敗/終止）時遞增 jobsVersion，
 * 各頁面把它放進 useEffect 依賴即可自動重新抓資料。
 *
 * 「下載到我的電腦」只顯示本瀏覽器發起的（lib/transfers），完成時在這裡自動觸發存檔，
 * 所以發起後切到別頁、甚至關掉分頁再回來（暫存 TTL 內）都拿得到檔案。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api } from "../lib/api";
import { myTransfers, saveTransfer, untrackTransfer } from "../lib/transfers";
import type { Job } from "../lib/types";

/* ---------- Toast ---------- */

export interface Toast {
  id: number;
  message: string;
  kind: "success" | "error" | "info";
}

interface AppState {
  toasts: Toast[];
  /** 顯示一則 toast（4.5 秒後自動消失，最多同時 4 則） */
  toast: (message: string, kind?: Toast["kind"]) => void;
  dismissToast: (id: number) => void;
  /** 目前進行中（queued/processing）的任務，全站共用 */
  activeJobs: Job[];
  /** 任一任務完成的遞增訊號，頁面靠它重新抓列表 */
  jobsVersion: number;
  /** 立即重新輪詢一次（建立/終止任務後呼叫，不等下個輪詢週期） */
  refreshJobs: () => void;
}

const Ctx = createContext<AppState | null>(null);

let toastSeq = 0;

export function AppProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [activeJobs, setActiveJobs] = useState<Job[]>([]);
  const [jobsVersion, setJobsVersion] = useState(0);
  const prevActiveIds = useRef<Set<string>>(new Set());
  /** 正在查詢結果的自己的下載，避免輪詢重疊時重複存檔 */
  const resolving = useRef<Set<string>>(new Set());

  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const toast = useCallback(
    (message: string, kind: Toast["kind"] = "info") => {
      const id = ++toastSeq;
      setToasts((t) => [...t.slice(-3), { id, message, kind }]);
      setTimeout(() => dismissToast(id), 4500);
    },
    [dismissToast],
  );

  /** 自己的下載離開 active 集合：完成就存檔，失敗就提示；查不到（已取走/過期/終止）就忘掉。 */
  const resolveTransfer = useCallback(
    async (id: string) => {
      resolving.current.add(id);
      try {
        const job = await api.getJob(id);
        if (job.status === "done") {
          if (document.hidden) return; // 背景分頁可能被擋下載，回前景的下一輪再存
          saveTransfer(id);
          untrackTransfer(id);
          toast(`下載完成，開始存檔：${job.media_title ?? ""}`.trim(), "success");
        } else if (job.status === "error") {
          untrackTransfer(id);
          toast(job.error_message ?? "下載失敗", "error");
        } else if (job.status === "cancelled") {
          untrackTransfer(id);
        }
        // queued/processing：輪詢回應比建立任務早到，下一輪就會出現在 active 集合
      } catch {
        untrackTransfer(id); // 404：檔案已取走、過期或任務被終止
      } finally {
        resolving.current.delete(id);
      }
    },
    [toast],
  );

  const poll = useCallback(async () => {
    try {
      const all = await api.listJobs(true);
      const mine = myTransfers();
      // 別人的「下載到我的電腦」不顯示
      const jobs = all.filter((j) => j.target !== "client" || mine.has(j.id));
      const allIds = new Set(all.map((j) => j.id));
      for (const id of mine) if (!allIds.has(id) && !resolving.current.has(id)) resolveTransfer(id);
      const ids = new Set(jobs.map((j) => j.id));
      // 有任務從 active 消失 = 完成或失敗 → 通知頁面刷新
      let finished = false;
      for (const id of prevActiveIds.current) if (!ids.has(id)) finished = true;
      prevActiveIds.current = ids;
      setActiveJobs(jobs);
      if (finished) setJobsVersion((v) => v + 1);
    } catch {
      /* 後端未啟動時安靜略過，啟動後自然恢復 */
    }
  }, [resolveTransfer]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const loop = async () => {
      clearTimeout(timer);
      timer = undefined;
      await poll();
      // 分頁在背景時不排下一輪，回到前景由 visibilitychange 重啟
      if (stopped || document.hidden || timer !== undefined) return;
      // 有進行中任務時 2s 一次；閒置時放慢
      timer = setTimeout(loop, prevActiveIds.current.size > 0 ? 2000 : 10000);
    };
    const onVisible = () => {
      if (!document.hidden) loop();
    };
    loop();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll]);

  const refreshJobs = useCallback(() => {
    poll();
    setJobsVersion((v) => v + 1);
  }, [poll]);

  return (
    <Ctx.Provider value={{ toasts, toast, dismissToast, activeJobs, jobsVersion, refreshJobs }}>
      {children}
    </Ctx.Provider>
  );
}

/** 取用全域狀態的 hook；必須在 AppProvider 內使用。 */
export function useApp(): AppState {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useApp 必須在 AppProvider 內使用");
  return ctx;
}
