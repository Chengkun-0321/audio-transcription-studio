/**
 * 首頁／下載器：貼 YouTube 網址 → 選 MP4/MP3 → 「下載到我的電腦」或「存進媒體庫」。
 * 兩者都由這台主機的 yt-dlp 下載；前者完成後由發起者的瀏覽器存檔（AppContext 觸發），
 * 伺服器傳完即刪、不進媒體庫。下方即時顯示進行中的下載（進度 + 速度）。
 */
import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useApp } from "../context/AppContext";
import { api } from "../lib/api";
import { STAGE_LABEL } from "../lib/format";
import { exitFast, spring } from "../lib/motion";
import { trackTransfer } from "../lib/transfers";
import type { Folder } from "../lib/types";
import { WaveformPulse } from "../components/sonar";
import { Button, MetaLine, ProgressBar, Segmented, Select } from "../components/ui";

const FEATURES = ["Metal 加速轉錄", "說話者識別", "AI 降噪", "TXT · SRT · DOCX"];

export function DownloaderPage() {
  const { toast, activeJobs, refreshJobs } = useApp();
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<"mp4" | "mp3">("mp4");
  const [folder, setFolder] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [submitting, setSubmitting] = useState<"library" | "client" | null>(null);

  useEffect(() => {
    api.listFolders().then(setFolders).catch(() => {});
  }, []);

  const downloads = activeJobs.filter((j) => j.type === "download");

  const hasClient = downloads.some((j) => j.target === "client");
  const hasLibrary = downloads.some((j) => j.target !== "client");

  const submit = async (target: "library" | "client") => {
    const u = url.trim();
    if (!u || submitting) return;
    if (!/^https?:\/\//.test(u)) {
      toast("請貼上完整的網址（http:// 或 https:// 開頭）", "error");
      return;
    }
    setSubmitting(target);
    try {
      const { job } = await api.downloadYoutube(u, format, folder, target);
      if (target === "client") trackTransfer(job.id);
      setUrl("");
      refreshJobs();
      toast(target === "client" ? "已加入下載佇列，完成後會自動存到你的裝置" : "已加入下載佇列", "success");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-10 pt-6 md:pt-14">
      <div className="text-center">
        <h1 className="font-display text-4xl font-semibold tracking-tight md:text-5xl">
          聽見
          <span className="bg-linear-to-r from-sonar to-[#6f8dff] bg-clip-text text-transparent">深處</span>
          的聲音
        </h1>
        <p className="mx-auto mt-4 max-w-md break-keep text-[15px] leading-relaxed text-fg-muted">
          貼上 YouTube 網址下載影音，或到媒體庫上傳檔案，
          <wbr />
          在這台主機完成轉錄——不經過任何雲端服務。
        </p>
        <ul className="mt-5 flex flex-wrap justify-center gap-2 text-xs text-fg-muted">
          {FEATURES.map((f) => (
            <li key={f} className="glass relative rounded-full px-3 py-1">
              {f}
            </li>
          ))}
        </ul>
      </div>

      {/* 表單：每個控制項上方都有欄位名稱；同一列控制項皆為 40px */}
      <div className="glass-card relative flex flex-col gap-5 rounded-panel p-5 sm:p-6">
        <label className="flex flex-col gap-2">
          <span className="px-1 text-xs font-medium text-fg-muted">YouTube 網址</span>
          <span className="relative block">
            <svg
              viewBox="0 0 24 24"
              className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-fg-muted"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              aria-hidden
            >
              <path
                d="M10 14a4.5 4.5 0 006.4 0l3-3a4.5 4.5 0 00-6.4-6.4l-1 1M14 10a4.5 4.5 0 00-6.4 0l-3 3a4.5 4.5 0 006.4 6.4l1-1"
                strokeLinecap="round"
              />
            </svg>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit("client")}
              placeholder="https://www.youtube.com/watch?v=…"
              className="field h-12 w-full rounded-full pl-12 pr-5 font-mono text-[15px] placeholder:text-fg-muted/60"
            />
          </span>
        </label>
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-2">
            <span id="dl-format-label" className="px-1 text-xs font-medium text-fg-muted">
              下載格式
            </span>
            <Segmented
              label="下載格式"
              value={format}
              onChange={setFormat}
              options={[
                { value: "mp4", label: "MP4 影片" },
                { value: "mp3", label: "MP3 音訊" },
              ]}
            />
          </div>
          <label className="flex min-w-40 flex-1 flex-col gap-2 md:flex-none">
            <span className="px-1 text-xs font-medium text-fg-muted">媒體庫資料夾</span>
            <Select value={folder ?? ""} onChange={(e) => setFolder(e.target.value || null)}>
              <option value="">未分類</option>
              {folders.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.name}
                </option>
              ))}
            </Select>
          </label>
          <div className="flex w-full gap-2 md:ml-auto md:w-auto">
            <Button
              onClick={() => submit("library")}
              disabled={!!submitting || !url.trim()}
              className="flex-1 px-5 md:flex-none"
            >
              {submitting === "library" ? "加入中…" : "存進媒體庫"}
            </Button>
            <Button
              variant="primary"
              onClick={() => submit("client")}
              disabled={!!submitting || !url.trim()}
              className="flex-1 px-5 md:flex-none"
            >
              {submitting === "client" ? "加入中…" : "下載到我的電腦"}
              <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
                <path d="M12 5v12m0 0l-5-5m5 5l5-5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </Button>
          </div>
        </div>
        <p className="px-1 text-xs leading-relaxed text-fg-muted">
          「下載到我的電腦」存到你目前這台裝置的下載資料夾，主機只暫存、傳完即刪；
          「存進媒體庫」留在主機上，可播放與轉錄。
        </p>
      </div>

      <AnimatePresence>
        {downloads.length > 0 && (
          <motion.div
            className="flex flex-col gap-3"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0, transition: spring }}
            exit={{ opacity: 0, transition: exitFast }}
          >
            <h2 className="flex items-center gap-2 px-1 font-display text-sm font-semibold text-fg-muted">
              <WaveformPulse size="sm" /> 下載中
            </h2>
            <AnimatePresence initial={false}>
              {downloads.map((j) => (
                <motion.div
                  key={j.id}
                  layout
                  className="glass-card relative rounded-panel p-4"
                  initial={{ opacity: 0, y: 10, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1, transition: spring }}
                  exit={{ opacity: 0, scale: 0.98, transition: exitFast }}
                >
                  <div className="mb-2.5 flex items-baseline justify-between gap-3">
                    <span className="truncate text-sm font-medium">{j.media_title || j.url}</span>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-amber">{j.progress}%</span>
                  </div>
                  <ProgressBar value={j.progress} processing />
                  <MetaLine
                    className="mt-2"
                    items={[
                      { label: "狀態", value: j.stage ? STAGE_LABEL[j.stage] : "排隊中" },
                      { label: "去向", value: j.target === "client" ? "我的電腦" : "媒體庫" },
                      { label: "格式", value: j.format?.toUpperCase() ?? "—" },
                      !!j.speed && { label: "速度", value: j.speed, mono: true },
                    ]}
                  />
                </motion.div>
              ))}
            </AnimatePresence>
            {hasClient && (
              <p className="px-1 text-xs text-fg-muted">
                「我的電腦」的下載完成後會自動存到這台裝置的下載資料夾，請保持此網站開著。
              </p>
            )}
            {hasLibrary && (
              <p className="px-1 text-xs text-fg-muted">
                「媒體庫」的下載完成後會出現在{" "}
                <Link to="/library" className="text-sonar hover:underline">
                  媒體庫
                </Link>
                ，可直接播放或轉錄。
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
