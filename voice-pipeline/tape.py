"""A call's sound and its timeline, kept on the box so a call can be played through the voice again (Carl, 12-26).

One folder per call under VC_VOICE_CALLS (unset: nothing is kept), readable only by this user:
  mic.wav, out.wav  his microphone as the pipeline received it, and the sound sent back to him (silence included)
  mic.t, out.t      for each piece of that sound, when it came or went and the samples before it: (float64 epoch s, uint32),
                    little endian; the same clock as the events
  events.jsonl      partials, finals, his voice on and off, each line sent, replies, cuts: {"at": epoch s, "ev": ...}
The server's own log (logs/brain.jsonl) has the rest under the same call id.

The call only puts its pieces in a queue; a thread writes them. A full queue or a disk error loses sound, never the call.
The WAV headers are kept true as it goes, so a call whose process was killed is still a whole file.
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import struct
import threading
import time

ROOT = os.environ.get("VC_VOICE_CALLS")
MAX_BYTES = int(float(os.environ.get("VC_VOICE_CALLS_GB", "20")) * 1e9)  # ~70 h of calls
QUEUED = 6000  # pieces waiting: ~40 s of a stalled disk
SYNC_SECS = 1.0


def wav_header(rate: int, size: int) -> bytes:
    return struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + size, b"WAVE", b"fmt ", 16, 1, 1, rate, rate * 2, 2, 16, b"data", size)


def private(path: str):
    return os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600), "wb")


def folder_bytes(path: str) -> int:
    n = 0
    for f in os.scandir(path):
        n += f.stat(follow_symlinks=False).st_size
    return n


def prune(root: str, limit: int, live: set[str]) -> list[str]:
    """The oldest calls go until the rest fit `limit` (names start with the time). A call being recorded stays."""
    calls = sorted(d.name for d in os.scandir(root) if d.is_dir(follow_symlinks=False))
    size = {c: folder_bytes(os.path.join(root, c)) for c in calls}
    total, gone = sum(size.values()), []
    for c in calls:
        if total <= limit:
            break
        if c in live:
            continue
        shutil.rmtree(os.path.join(root, c), ignore_errors=True)
        total -= size[c]
        gone.append(c)
    return gone


class Sound:
    def __init__(self, folder: str, name: str):
        self.path = os.path.join(folder, name)
        self.wav = self.times = None
        self.rate = self.size = 0

    def write(self, at: float, pcm: bytes, rate: int) -> None:
        if self.wav is None:
            self.rate = rate
            self.wav, self.times = private(self.path + ".wav"), private(self.path + ".t")
            self.wav.write(wav_header(rate, 0))
        if rate != self.rate:
            return
        self.times.write(struct.pack("<dI", at, self.size // 2))
        self.wav.write(pcm)
        self.size += len(pcm)

    def sync(self) -> None:
        if self.wav is None:
            return
        self.wav.flush()
        os.pwrite(self.wav.fileno(), wav_header(self.rate, self.size), 0)
        self.times.flush()

    def close(self) -> None:
        self.sync()
        for f in (self.wav, self.times):
            if f is not None:
                f.close()


LIVE: dict[str, "Tape"] = {}


class Tape:
    def __init__(self, root: str, call_id: str):
        self.call_id = call_id
        self.root = root
        self.name = time.strftime("%Y%m%d-%H%M%S-", time.gmtime()) + "".join(c for c in call_id if c.isalnum() or c in "-_")[:60]
        self.q: queue.Queue = queue.Queue(QUEUED)
        self.lost = 0
        self.thread = threading.Thread(target=self._run, name="tape", daemon=True)
        self.thread.start()

    def _put(self, item) -> None:
        try:
            self.q.put_nowait(item)
        except queue.Full:
            self.lost += 1

    def mic(self, pcm: bytes, rate: int) -> None:
        self._put(("mic", time.time(), pcm, rate))

    def out(self, pcm: bytes, rate: int) -> None:
        self._put(("out", time.time(), pcm, rate))

    def event(self, ev: str, **o) -> None:
        self._put(("ev", time.time(), {"ev": ev, **o}, 0))

    def close(self) -> None:
        """The call is over: what is queued is written and the files closed, behind the call's back."""
        if LIVE.get(self.call_id) is self:
            LIVE.pop(self.call_id)
        self._put(None)

    def _folder(self) -> str:
        os.makedirs(self.root, mode=0o700, exist_ok=True)
        os.chmod(self.root, 0o700)
        for i in range(1, 50):  # the same call again within its second (a reconnect)
            path = os.path.join(self.root, self.name + (f"-{i}" if i > 1 else ""))
            try:
                os.mkdir(path, 0o700)
                self.name = os.path.basename(path)
                return path
            except FileExistsError:
                continue
        raise OSError("no folder for the call")

    def _run(self) -> None:
        sounds: dict[str, Sound] = {}
        events = None
        try:
            folder = self._folder()
            sounds = {"mic": Sound(folder, "mic"), "out": Sound(folder, "out")}
            events = private(os.path.join(folder, "events.jsonl"))
            synced = time.monotonic()
            pruned = False
            while True:
                try:
                    item = self.q.get(timeout=SYNC_SECS)
                except queue.Empty:
                    item = False
                if item is None:
                    break
                if item:
                    kind, at, what, rate = item
                    if kind == "ev":
                        events.write((json.dumps({"at": round(at, 4), **what}, ensure_ascii=False) + "\n").encode())
                    else:
                        sounds[kind].write(at, what, rate)
                if time.monotonic() - synced >= SYNC_SECS:
                    synced = time.monotonic()
                    for s in sounds.values():
                        s.sync()
                    events.flush()
                    if not pruned:
                        pruned = True
                        prune(self.root, MAX_BYTES, {self.name, *(t.name for t in list(LIVE.values()))})
            if self.lost:
                events.write((json.dumps({"at": time.time(), "ev": "tape.lost", "pieces": self.lost}) + "\n").encode())
        except Exception as e:  # the disk: the call goes on without its record
            import logging

            logging.getLogger("asyncio").warning(f"the call's recording stopped: {type(e).__name__}: {e}")
        finally:
            if LIVE.get(self.call_id) is self:
                LIVE.pop(self.call_id, None)
            for f in (*sounds.values(), events):
                try:
                    if f is not None:
                        f.close()
                except Exception:
                    pass


def start(call_id: str) -> Tape | None:
    if not ROOT:
        return None
    try:
        t = Tape(ROOT, call_id)
    except Exception:
        return None
    LIVE[call_id] = t
    return t


def event(call_id: str | None, ev: str, **o) -> None:
    t = LIVE.get(call_id or "")
    if t is not None:
        t.event(ev, **o)
