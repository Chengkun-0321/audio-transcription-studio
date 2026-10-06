"""媒體 API：上傳、YouTube 下載（存媒體庫或傳回發起者裝置）、列表、播放串流、改名、搬移、刪除。"""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask

from .. import config, storage
from ..services import downloader

router = APIRouter(prefix="/api/media", tags=["media"])

_MEDIA_TYPES = {".mp4": "video/mp4", ".mov": "video/quicktime",
                ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac",
                ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/opus"}


def _media_dir_or_404(media_id: str) -> Path:
    """依 ID 取媒體目錄，不存在直接回 404。"""
    d = storage.find_media_dir(media_id)
    if d is None:
        raise HTTPException(404, "找不到此媒體")
    return d


@router.post("/upload")
def upload(file: UploadFile, folder: Optional[str] = Form(None)):
    """上傳媒體檔（multipart）。以 1MB 分塊寫入避免大檔佔記憶體。

    刻意用同步函式（FastAPI 丟 threadpool）：寫檔與 ffprobe（最長 60 秒）若在
    async 函式裡跑會卡住 event loop，上傳期間所有請求（含任務輪詢）都沒回應。
    """
    ext = Path(file.filename or "").suffix.lower()
    if ext not in config.ALLOWED_UPLOAD_EXTS:
        raise HTTPException(400, f"不支援的格式 {ext or '(無副檔名)'}")
    try:
        media_dir = storage.create_media_entry(
            folder=folder,
            title=Path(file.filename).stem,
            original_filename=file.filename,
            source_type="upload",
            ext=ext,
        )
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(400, str(e))

    dest = media_dir / f"source{ext}"
    with dest.open("wb") as f:
        shutil.copyfileobj(file.file, f, 1024 * 1024)
    storage.update_meta(media_dir, duration_seconds=storage.probe_duration(dest))
    return storage.media_summary(media_dir)


class YoutubeReq(BaseModel):
    url: str
    folder: Optional[str] = None
    format: str = "mp4"  # mp4 | mp3
    # library = 存進媒體庫；client = 伺服器代下載後傳回發起者的瀏覽器，不進媒體庫
    target: Literal["library", "client"] = "library"


@router.post("/youtube")
def youtube(req: YoutubeReq, background: BackgroundTasks):
    """建立 YouTube 下載任務：先建條目，實際下載交給背景 job。

    yt-dlp 一定在這台主機跑（瀏覽器無法直接抓 YouTube）；target=client 時存到暫存目錄，
    完成後由發起者的瀏覽器經 /transfers/{job_id}/file 取走。
    """
    if req.format not in ("mp4", "mp3"):
        raise HTTPException(400, "format 必須是 mp4 或 mp3")
    url = req.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "請貼上有效的網址")
    storage.cleanup_transfers()
    try:
        if req.target == "client":
            media_dir = storage.create_transfer_entry(url)
        else:
            media_dir = storage.create_media_entry(
                folder=req.folder,
                title=url,  # 下載完成後以影片標題覆蓋
                original_filename="",
                source_type="youtube",
                source_url=url,
            )
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(400, str(e))
    job = storage.create_job(media_dir, "download", url=url, format=req.format, target=req.target)
    background.add_task(downloader.download, job["id"], media_dir, url, req.format)
    if req.target == "client":
        return {"media": None, "job": job}
    return {"media": storage.media_summary(media_dir), "job": job}


@router.get("/transfers/{job_id}/file")
def transfer_file(job_id: str):
    """「下載到我的電腦」完成後的檔案：以附件回傳給瀏覽器存檔，傳完即刪暫存。

    中途斷線沒傳完的不會刪，由 cleanup_transfers 依 TTL 清掉。
    """
    d = storage.transfer_dir(job_id)
    job = storage.get_job(job_id) if d else None
    if job is None:
        raise HTTPException(404, "找不到此下載（可能已存過檔或已過期）")
    if job["status"] != "done":
        raise HTTPException(409, "下載尚未完成")
    src = storage.source_file(d)
    if src is None:
        raise HTTPException(404, "找不到下載的檔案")
    title = storage.read_json(d / "meta.json").get("title") or job_id
    return FileResponse(
        src,
        media_type=_MEDIA_TYPES.get(src.suffix.lower(), "application/octet-stream"),
        filename=f"{title}{src.suffix}",  # Starlette 會產生 attachment + RFC 5987 編碼的檔名
        background=BackgroundTask(storage.delete_transfer, d),
    )


@router.get("")
def list_media(folder: Optional[str] = None):
    """媒體列表。folder 省略=全部、"inbox"=未分類、其他=指定資料夾。"""
    return storage.list_media(folder)


@router.get("/{media_id}")
def get_media(media_id: str):
    """單一媒體完整資訊（meta + 任務列表）。"""
    return storage.media_summary(_media_dir_or_404(media_id))


@router.get("/{media_id}/file")
def media_file(media_id: str):
    """原始媒體檔串流：站內 <video>/<audio> 播放的來源。"""
    src = storage.source_file(_media_dir_or_404(media_id))
    if src is None:
        raise HTTPException(404, "媒體檔尚未就緒")
    # Starlette FileResponse 原生支援 HTTP Range，<video>/<audio> 可拖曳 seek
    return FileResponse(src, media_type=_MEDIA_TYPES.get(src.suffix.lower(),
                                                         "application/octet-stream"))


class RenameReq(BaseModel):
    title: str


@router.patch("/{media_id}")
def rename(media_id: str, req: RenameReq):
    """媒體改名（只改 meta 的 title，不動實體檔名）。"""
    if not req.title.strip():
        raise HTTPException(400, "名稱不可為空")
    d = _media_dir_or_404(media_id)
    storage.update_meta(d, title=req.title.strip())
    return storage.media_summary(d)


class MoveReq(BaseModel):
    folder: Optional[str] = None  # None/"inbox" = 移回未分類


@router.patch("/{media_id}/move")
def move(media_id: str, req: MoveReq):
    """搬移媒體到指定資料夾（folder=null 移回未分類）。"""
    d = _media_dir_or_404(media_id)
    try:
        new_dir = storage.move_media(d, req.folder)
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(400, str(e))
    return storage.media_summary(new_dir)


@router.delete("/{media_id}")
def delete(media_id: str):
    """刪除媒體（原始檔 + 所有轉錄結果一併刪除，無法復原）。"""
    storage.delete_media(_media_dir_or_404(media_id))
    return {"ok": True}
