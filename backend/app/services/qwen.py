"""Qwen3-ASR 台灣華語微調版：轉錄 + 強制對齊 + 組句，由 transcriber 逐塊呼叫。

與 Whisper 的差異（決定了這個檔案要做的事）：
- Qwen 只輸出一整段有標點的文字，沒有時間。另外用對齊模型（ForcedAligner）把每個字
  對回音訊，再依標點切成句子
- 對齊結果不含標點與空白，要對回原文、併進前一個字；否則說話者識別在句中切開時
  由字詞重組文字，標點會不見
- 微調版大多輸出繁體，但少數塊會整段或零星冒出簡體，見 _to_taiwan

套件內部會再把每塊切成約 30 秒。套件的全域模型快取用到底線開頭的類別（release），
所以 requirements 鎖版本，升版前要確認 _ModelHolder／_TokenizerHolder 還在。
"""
from __future__ import annotations

import logging
import re
import unicodedata
from functools import cache
from pathlib import Path
from typing import Optional, Sequence

import numpy as np

from .audio import SAMPLE_RATE

# 前端語言代碼 → Qwen 的語言名稱；不在表內的（如烏克蘭語）模型不支援，交給它自動判斷
_LANGUAGES = {
    "zh": "Chinese", "en": "English", "ja": "Japanese", "ko": "Korean", "fr": "French",
    "de": "German", "es": "Spanish", "it": "Italian", "pt": "Portuguese", "ru": "Russian",
    "th": "Thai", "vi": "Vietnamese", "id": "Indonesian", "ms": "Malay", "hi": "Hindi",
    "ar": "Arabic", "tr": "Turkish", "nl": "Dutch", "pl": "Polish",
}
_CODES = {name: code for code, name in _LANGUAGES.items()} | {"Cantonese": "zh"}

SOFT_WIDTH = 24      # 句子寬度（中文字算 2）達此值後，遇到逗號就換句
PAUSE = 1.0          # 逗號後停頓達此秒數就換句，不論句子多短
MAX_WIDTH = 80       # 沒有標點可切的長句上限，超過就在最長的停頓處切開
MIN_WORD = 0.2       # 對齊模型約 15% 的字給出零長度；太短的補到這個長度，但不蓋到下一個字

_END_RE = re.compile(r"[。！？!?；;]|\.(?=\s|$)")
_COMMA_RE = re.compile(r"[，、,：:](?=\s|$)")
_OPENING = "「『（《〈【([{“‘"

_log = logging.getLogger("uvicorn.error")
_loaded: Optional[tuple] = None  # (模型路徑, Session, ForcedAligner)


def _load(paths: list[Path]) -> tuple:
    """載入轉錄與對齊模型；同一組路徑沿用已載入的。兩個模型同時常駐約 3.5GB。"""
    global _loaded
    release(keep=paths)
    if _loaded is None:
        import mlx.core as mx
        from mlx_qwen3_asr import ForcedAligner, Session

        asr, aligner = (str(p) for p in paths)
        _loaded = (paths, Session(model=asr, dtype=mx.float16), ForcedAligner(aligner))
    return _loaded[1:]


def release(keep: Sequence[Path] = ()) -> None:
    """放掉模型，除非載入的就是 keep；記憶體由呼叫端（transcriber.release_models）統一回收。"""
    global _loaded
    if _loaded is None or _loaded[0] == keep:
        return
    from mlx_qwen3_asr.load_models import _ModelHolder
    from mlx_qwen3_asr.tokenizer import _TokenizerHolder

    _loaded = None
    _ModelHolder.clear()  # 對齊模型存在套件的全域快取，不清會一直佔著
    _TokenizerHolder._cache.clear()


def transcribe_chunk(audio: np.ndarray, paths: list[Path],
                     language: Optional[str]) -> tuple[Optional[str], list[dict]]:
    """轉錄一塊音訊，回傳 (語言代碼, 句子)；時間以這塊的開頭為 0。

    language 為 None 時由模型判斷；聽不出語言（無語音）時回傳的代碼也是 None。
    """
    session, aligner = _load(paths)
    result = session.transcribe(audio, language=_LANGUAGES.get(language or ""), return_chunks=True)
    code = language or _CODES.get(result.language)

    segments: list[dict] = []
    for c in result.chunks or []:
        if c["finish_reason"] != "eos":  # 陷入重複或超過長度上限而提早停止，後面的內容會缺
            _log.warning("Qwen 在這塊的 %.0f–%.0f 秒提早停止（%s）", c["start"], c["end"], c["finish_reason"])
        text = c["text"].strip()
        if not text:
            continue
        if (code or "").startswith("zh"):
            text = _to_taiwan(text)
        piece = audio[int(c["start"] * SAMPLE_RATE):int(c["end"] * SAMPLE_RATE)]
        # 語言參數只影響斷詞；固定用 Chinese（中文逐字、其他依空白）。日韓語的專用斷詞
        # 要另裝套件，沒裝會直接丟例外
        words = _words(text, aligner.align(piece, text, "Chinese"), c["start"], c["end"])
        segments += _sentences(words)
    return code, segments


@cache
def _converters():
    """(簡體專用字, s2tw, t2tw)。簡體專用字 = 對應的繁體選項不含自己的字，排除「只、台、里」等兩用字。"""
    import opencc

    table = Path(opencc.__file__).parent / "dictionary" / "STCharacters.txt"
    rows = (line.split("\t") for line in table.read_text("utf-8").splitlines() if "\t" in line)
    simplified = frozenset(s for s, options in rows if s not in options.split())
    return simplified, opencc.OpenCC("s2tw"), opencc.OpenCC("t2tw")


def _to_taiwan(text: str) -> str:
    """統一成台灣繁體。

    已是繁體的文字不可以再過 s2tw：它把每個字當簡體看，會把「只有」改成「隻有」、
    「一台」改成「一臺」。所以只有出現簡體專用字的塊才轉，轉完再修正這兩個字。
    """
    simplified, s2tw, t2tw = _converters()
    if not any(ch in simplified for ch in text):
        return t2tw.convert(text)
    text = s2tw.convert(text).replace("臺", "台")
    return re.sub(r"(?<![一二兩三四五六七八九十百幾這那每\d])隻(?=[有是要能會])", "只", text)


def _is_kept(ch: str) -> bool:
    """對齊模型斷詞時保留的字元（文字、數字、撇號），其餘會被丟掉；規則同套件的 is_kept_char。"""
    return ch == "'" or unicodedata.category(ch)[0] in "LN"


def _words(text: str, aligned: list, offset: float, limit: float) -> list[dict]:
    """把對齊結果對回原文，回傳 [{word, start, end}]；word 依序接起來等於原文。

    標點與空白併入前一個字，左引號與左括號留給下一個字。
    """
    words: list[dict] = []
    pos = 0
    for a in aligned:
        end, need = pos, len(a.text)
        while need > 0 and end < len(text):
            need -= _is_kept(text[end])
            end += 1
        while end < len(text) and not _is_kept(text[end]) and text[end] not in _OPENING:
            end += 1
        words.append({"word": text[pos:end], "start": offset + a.start_time, "end": offset + a.end_time})
        pos = end
    if not words:  # 整段沒有可對齊的字（只有符號）
        return [{"word": text, "start": offset, "end": limit}]
    words[-1]["word"] += text[pos:]

    for w, nxt in zip(words, [*words[1:], {"start": limit}]):
        if w["end"] - w["start"] < MIN_WORD:
            w["end"] = max(w["end"], min(w["start"] + MIN_WORD, nxt["start"]))
    return words


def _width(words: list[dict]) -> int:
    """顯示寬度：中日韓字元算 2，其餘算 1。"""
    return sum(2 if unicodedata.east_asian_width(ch) in "WF" else 1 for w in words for ch in w["word"])


def _split_long(words: list[dict]) -> list[list[dict]]:
    """超過 MAX_WIDTH 的句子在中段最長的停頓處切開，直到都不超過。"""
    if _width(words) <= MAX_WIDTH or len(words) < 4:
        return [words]
    quarter = len(words) // 4
    cut = max(range(quarter, len(words) - quarter),
              key=lambda i: words[i]["start"] - words[i - 1]["end"])
    return _split_long(words[:cut]) + _split_long(words[cut:])


def _sentences(words: list[dict]) -> list[dict]:
    """依標點切句：句末標點一定切，逗號在句子夠長或後面有停頓時切。

    不在沒有標點的停頓處切：實測這種停頓約三分之一是對齊誤差，會切斷詞（狀｜況、攻｜擊）。
    """
    groups: list[list[dict]] = [[]]
    for w, nxt in zip(words, [*words[1:], None]):
        groups[-1].append(w)
        if nxt is None:
            break
        # 時間完全沒有長度的句子不能單獨成句（SRT 會出現零秒字幕），併到下一句
        if w["end"] > groups[-1][0]["start"] and (
            _END_RE.search(w["word"])
            or _COMMA_RE.search(w["word"])
            and (_width(groups[-1]) >= SOFT_WIDTH or nxt["start"] - w["end"] >= PAUSE)
        ):
            groups.append([])

    return [
        {"start": g[0]["start"], "end": g[-1]["end"], "text": "".join(w["word"] for w in g).strip(), "words": g}
        for group in groups for g in _split_long(group)
    ]
