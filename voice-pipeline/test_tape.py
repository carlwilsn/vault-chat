"""A call's recording (tape.py): whole files on one clock, private, capped, and never in the call's way.

  python test_tape.py
"""

from __future__ import annotations

import json
import os
import signal
import struct
import subprocess
import sys
import tempfile
import time
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tape  # noqa: E402


def times(path):
    return list(struct.iter_unpack("<dI", open(path, "rb").read()))


def test_a_call_is_kept_whole_on_one_clock_for_this_user_only():
    with tempfile.TemporaryDirectory() as d:
        tape.ROOT = os.path.join(d, "calls")
        t = tape.start("bc-1")
        t0 = time.time()
        for i in range(50):
            t.mic(struct.pack("<320h", *[i] * 320), 16000)
            t.out(bytes(960), 24000)
        tape.event("bc-1", "sent", text="Hé?")
        t.close()
        t.thread.join(5)
        assert "bc-1" not in tape.LIVE
        c = os.path.join(tape.ROOT, t.name)
        w = wave.open(os.path.join(c, "mic.wav"))
        assert (w.getframerate(), w.getnframes()) == (16000, 16000)
        pcm = w.readframes(16000)
        assert struct.unpack("<h", pcm[-2:])[0] == 49
        m = times(os.path.join(c, "mic.t"))
        assert len(m) == 50 and m[49][1] == 49 * 320 and t0 <= m[0][0] <= m[-1][0] <= time.time()
        assert wave.open(os.path.join(c, "out.wav")).getnframes() == 24000
        e = json.loads(open(os.path.join(c, "events.jsonl")).read())
        assert e["ev"] == "sent" and e["text"] == "Hé?" and abs(e["at"] - t0) < 1
        assert os.stat(tape.ROOT).st_mode & 0o777 == 0o700 and os.stat(c).st_mode & 0o777 == 0o700
        assert all(os.stat(os.path.join(c, f)).st_mode & 0o777 == 0o600 for f in os.listdir(c))


def test_a_killed_process_leaves_whole_files():
    with tempfile.TemporaryDirectory() as d:
        code = "import tape,time\nt=tape.start('bc-2')\nwhile True:\n t.mic(bytes(640),16000); t.event('partial',text='x'); time.sleep(.02)"
        p = subprocess.Popen([sys.executable, "-c", code], cwd=os.path.dirname(os.path.abspath(__file__)), env={**os.environ, "VC_VOICE_CALLS": d})
        time.sleep(3.2)
        p.send_signal(signal.SIGKILL)
        p.wait()
        (c,) = os.listdir(d)
        n = wave.open(os.path.join(d, c, "mic.wav")).getnframes()
        assert n >= 16000, n  # at most the last second or so is missing
        for line in open(os.path.join(d, c, "events.jsonl")).read().split("\n")[:-1]:
            json.loads(line)


def test_a_stalled_or_missing_disk_never_holds_the_call():
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, "file"), "w").close()
        tape.ROOT = os.path.join(d, "file", "calls")  # cannot be made
        t = tape.start("bc-3")
        t.thread.join(5)
        a = time.perf_counter()
        for _ in range(tape.QUEUED + 1000):
            t.mic(bytes(640), 16000)
        t.close()
        assert time.perf_counter() - a < 0.5 and t.lost >= 1000
    tape.ROOT = None
    assert tape.start("bc-4") is None
    tape.event("bc-4", "sent")


def test_the_oldest_calls_go_first_and_never_the_one_being_recorded():
    with tempfile.TemporaryDirectory() as d:
        for n in ("1", "2", "3", "4"):
            os.mkdir(os.path.join(d, n))
            with open(os.path.join(d, n, "mic.wav"), "wb") as f:
                f.write(bytes(100))
        assert tape.prune(d, 250, {"1"}) == ["2", "3"]
        assert sorted(os.listdir(d)) == ["1", "4"]


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok  {name}")
