"""vault-chat's voice pipeline on the box: the call's ears and mouth, never its brain.

Pipecat (pinned in requirements.txt):
  device ──WebRTC over the tailnet (SmallWebRTC, P2P: no media server, no public port)──▶
  Silero VAD + Smart Turn v3 (CPU) → STT → the brain → TTS → back as the WebRTC track.

The brain is one of:
  pi    the conversation's own pi agent, through the vault-chat server on loopback
        (POST /v1/chat/completions with the call's token; server/voiceBrain.ts). Only
        Carl's newest words go; pi has the whole record. What the conversation says
        outside a request (a typed turn, a background agent report) arrives on the call's
        speak channel and is said when Carl is quiet.
  echo  says back what it heard (step 1: proves transport, turn-taking and barge-in).

STT and TTS: chosen per call by the server (server/voiceProvider.ts, call["provider"]): "local" (Kokoro TTS, voice
af_heart, and Whisper STT, all on this machine: free, no key) or "elevenlabs" (the ElevenLabs voice plugin with the
key from Keys). VC_STT / VC_TTS (kokoro|whisper|elevenlabs) pin one for tests; unset ("auto") the call decides.
Local models download once, on first need, into VC_VOICE_MODELS (the app's data dir), progress on stdout as
"[voice models] ..." lines (the server copies them to voice-pipeline.log).

Signalling: POST /offer on 127.0.0.1 (the vault-chat server forwards the device's offer, with the
call's secrets, from its tailnet route). Keys arrive in that request, never on argv or in logs.
"""

from __future__ import annotations

import os
import sys

# Bind before ALL unrelated startup imports (even asyncio can be cold/blocked).
# Ownership refusal must not wait for the rest of Python or provider startup.
# Bind before importing inference/audio dependencies. Retain the same socket through aiohttp.
from listener import bind_listener
LISTENER = None
if __name__ == "__main__":
    try:
        LISTENER = bind_listener()
    except OSError as error:
        print(f"[voice bind] port={os.environ.get('VC_VOICE_PORT', '?')} errno={error.errno}", file=sys.stderr, flush=True)
        sys.exit(98 if error.errno == 98 else 1)
import asyncio
import json
import logging
import re
import threading
import time
from datetime import datetime
from typing import Any

import aiohttp
from aiohttp import web
from loguru import logger

import numpy as np
from pipecat.audio.turn.base_turn_analyzer import EndOfTurnState
from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.clocks.system_clock import SystemClock
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    Frame,
    InputAudioRawFrame,
    InterimTranscriptionFrame,
    InterruptionFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    LLMTextFrame,
    TranscriptionFrame,
    TTSAudioRawFrame,
    TTSSpeakFrame,
    TTSTextFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.observers.user_bot_latency_observer import UserBotLatencyObserver
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import (
    LLMContextAggregatorPair,
    LLMUserAggregatorParams,
)
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.transports.base_transport import TransportParams
from pipecat.turns.types import ProcessFrameResult
from pipecat.turns.user_start import MinWordsUserTurnStartStrategy
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.transports.smallwebrtc.request_handler import (
    SmallWebRTCRequest,
    SmallWebRTCRequestHandler,
)
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport

import local_voice
import tape

PORT = int(os.environ["VC_VOICE_PORT"])
BRAIN = os.environ.get("VC_VOICE_BRAIN_MODE", "pi")  # pi | echo
STT = os.environ.get("VC_STT", "auto")  # auto | whisper | elevenlabs
TTS = os.environ.get("VC_TTS", "auto")  # auto | kokoro | elevenlabs
LOG = os.environ.get("VC_VOICE_LOG")  # a JSONL file: one line per measured turn
# Silence before the turn model is asked (Smart Turn v3 decides the rest).
VAD_STOP_SECS = float(os.environ.get("VC_VAD_STOP_SECS", "0.2"))
# Voice before a turn starts, and so before a barge-in stops the reply (Silero's default 0.2).
VAD_START_SECS = float(os.environ.get("VC_VAD_START_SECS", "0.2"))
# No audio from the device for this long while "speaking" counts as silence (see run_call).
AUDIO_IDLE_SECS = float(os.environ.get("VC_AUDIO_IDLE_SECS", "0.25"))
# Incomplete-turn watchdog, not the VAD silence window or the transport DTX timeout.
# Keep Pipecat's grace (5 s in 1.12.0); completed turns bypass this watchdog.
TURN_STOP_TIMEOUT_SECS = float(os.environ.get(
    "VC_TURN_STOP_TIMEOUT_SECS", str(LLMUserAggregatorParams().user_turn_stop_timeout),
))


def jlog(**o: Any) -> None:
    if o.get("ev") and o.get("call"):
        tape.event(o["call"], **{k: v for k, v in o.items() if k != "call"})
    if not LOG:
        return
    with open(LOG, "a", encoding="utf8") as f:
        f.write(json.dumps({"at": time.time(), **o}) + "\n")


# The live calls' secrets (the ElevenLabs key, the call's token): cut out of everything this process logs.
SECRETS: set[str] = set()


def redact(text: str) -> str:
    for s in SECRETS:
        text = text.replace(s, "***")
    return re.sub(r"(?i)(xi-api-key|authorization|bearer|api[_-]?key|token)(['\"]?\s*[:=]\s*['\"]?|\s+)[^\s'\",}]+", r"\1\2***", text)


def log_problems() -> None:
    """Warnings and errors (Pipecat's, asyncio's, ours) to voice-pipeline.log beside the turn log, secrets cut out: this
    process's stderr is not kept, so a call that failed inside it used to leave nothing to read."""
    if not LOG:
        return
    path = os.path.join(os.path.dirname(LOG), "voice-pipeline.log")

    def write(line: str) -> None:
        try:
            with open(path, "a", encoding="utf8") as f:
                f.write(redact(line)[:2000].rstrip() + "\n")
        except OSError:
            pass

    class Std(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            why = f": {record.exc_info[0].__name__}: {record.exc_info[1]}" if record.exc_info and record.exc_info[0] else ""
            write(f"{datetime.now().isoformat(timespec='seconds')} {record.levelname} {record.name} {record.getMessage()}{why}")

    # No traceback values (diagnose): they can hold a request's headers.
    logger.add(lambda m: write(str(m)), level="WARNING", format="{time:YYYY-MM-DDTHH:mm:ss} {level} {name}:{line} {message}", backtrace=False, diagnose=False)
    for name in ("asyncio", "aiohttp"):
        logging.getLogger(name).addHandler(Std(logging.WARNING))


# ---------------------------------------------------------------- services (swappable)


def providers(call: dict) -> tuple[str, str]:
    """(stt, tts) for this call: a pinned VC_STT / VC_TTS, else the server's word, else local."""
    word = call.get("provider")
    stt = STT if STT != "auto" else ("elevenlabs" if word == "elevenlabs" else "whisper")
    tts = TTS if TTS != "auto" else ("elevenlabs" if word == "elevenlabs" else "kokoro")
    return stt, tts


def keep_words(frame: Frame) -> None:
    """His finished line is never lost to an interruption. The first partial of a line starts his turn, which interrupts:
    every queue on the way is emptied, and a final that had already arrived behind that partial (a short line, the turn
    model busy) went with it: a turn with no words, never answered."""
    if isinstance(frame, TranscriptionFrame):
        frame.interruptible = False


def make_stt(call: dict):
    stt, _ = providers(call)
    if stt == "elevenlabs":
        from pipecat.services.elevenlabs.stt import ElevenLabsRealtimeSTTService

        class KeptWords(ElevenLabsRealtimeSTTService):
            async def push_frame(self, frame, direction=FrameDirection.DOWNSTREAM):
                keep_words(frame)
                await super().push_frame(frame, direction)

        return KeptWords(api_key=call["elKey"])
    if stt == "whisper":
        return local_voice.stt()
    raise ValueError(f"unknown STT {stt}")


class AudioClock:
    """Where an ElevenLabs reply's audio is: the seconds of audio received before each chunk. Its alignment's times are
    relative to its own chunk, so a word starts at (audio before the chunk) + (its first character's time). Pipecat
    sums the chunks' last-character ends instead, which leaves out each chunk's trailing silence: measured on the live
    websocket path (Flash v2.5, 2026-12-09) its word times ran up to 115 ms early by a reply's end, and a caption early
    is a caption ahead of the voice."""

    def __init__(self):
        self.at = 0.0

    def chunk(self, n_bytes: int, rate: int, channels: int = 1) -> float:
        start = self.at
        self.at += n_bytes / 2 / max(1, rate) / max(1, channels)
        return start

    def reset(self) -> None:
        self.at = 0.0


def make_tts(call: dict):
    _, tts = providers(call)
    if tts == "elevenlabs":
        from pipecat.frames.frames import TTSAudioRawFrame
        from pipecat.services.elevenlabs.dialogue.tts import ElevenLabsDialogueTTSService
        from pipecat.services.tts_service import AggregatedFrameSequencer, TextAggregationMode
        from pipecat.utils.text.simple_text_aggregator import SimpleTextAggregator

        class AudioClockedElevenLabs(ElevenLabsDialogueTTSService):
            """Eleven v4 Turbo over ElevenLabs' dialogue socket (the only one that streams it). Word frames on the
            audio's own clock (AudioClock): each chunk's alignment is placed at the audio before it, so a word's frame
            leaves the transport as its sound starts (the captions, the cues)."""

            def __init__(self, *a, **k):
                self._vc_clock = AudioClock()
                self._vc_pauses: dict[str, list[float]] = {}  # per reply: the silence owed after each piece sent
                super().__init__(*a, **k)
                if BRAIN == "pi":
                    # The brain already sends whole speakable pieces (server/speakable.ts): no second round of sentence
                    # buffering here (it held a first clause until the sentence ended). Pipecat fixes this service to
                    # sentences because bare tokens would be split mid-word; our pieces are whole words.
                    self._text_aggregation_mode = TextAggregationMode.TOKEN
                    self._text_aggregator = SimpleTextAggregator(aggregation_type=TextAggregationMode.TOKEN)
                    self._aggregated_frame_sequencer = AggregatedFrameSequencer(name=str(self), streaming=True)

            def _reset_word_clock(self):
                super()._reset_word_clock()
                self._vc_clock.reset()

            async def append_to_audio_context(self, context_id, frame):
                if isinstance(frame, TTSAudioRawFrame):
                    # The alignment of this message is read right after its audio is appended (pipecat
                    # ElevenLabsDialogueTTSService._handle_message): it starts where this chunk's audio starts.
                    self._cumulative_time = self._vc_clock.chunk(len(frame.audio), frame.sample_rate, frame.num_channels)
                await super().append_to_audio_context(context_id, frame)

            async def _send_text(self, text, context_id):
                # v4 takes no <break> tag: the pause is silence put after this piece's audio (_handle_message).
                said, pause = split_pause(text)
                if not said.strip():
                    return
                self._vc_pauses.setdefault(context_id, []).append(pause)
                await super()._send_text(said if said[-1].isspace() else said + " ", context_id)
                # Each piece is a whole clause or sentence: say it at once. The server otherwise holds text until it has
                # about 40 characters and 8 words, which is longer than a short first sentence.
                await self.flush_audio(context_id)

            async def _handle_message(self, msg):
                await super()._handle_message(msg)
                context_id = msg.get("context_id")
                if msg.get("is_final"):
                    self._vc_pauses.pop(context_id, None)
                elif msg.get("is_final_audio_for_turn") and self._vc_pauses.get(context_id):  # one per flushed piece
                    pause = self._vc_pauses[context_id].pop(0)
                    if pause and self.audio_context_available(context_id):
                        quiet = b"\0\0" * int(pause * self.sample_rate)
                        await self.append_to_audio_context(context_id, TTSAudioRawFrame(quiet, self.sample_rate, 1, context_id=context_id))

        return AudioClockedElevenLabs(
            api_key=call["elKey"],
            # At v4's own pace: it has no speed setting.
            settings=ElevenLabsDialogueTTSService.Settings(model="eleven_v4_turbo", voice=call.get("voiceId") or "nPczCjzI2devNBz1zQrb"),
        )
    if tts == "kokoro":
        from pipecat.services.tts_service import TextAggregationMode

        return local_voice.tts(text_aggregation_mode=TextAggregationMode.TOKEN if BRAIN == "pi" else TextAggregationMode.SENTENCE)
    raise ValueError(f"unknown TTS {tts}")


def make_brain(call: dict):
    if BRAIN == "echo":
        return EchoBrain()
    from pipecat.services.openai.llm import OpenAILLMService

    # pi on loopback, through vault-chat: an OpenAI-shaped stream of pi's own text, already speakable.
    return OpenAILLMService(
        api_key=call["token"],
        base_url=f"{call['base']}/v1",
        model="pi",
        retry_timeout_secs=120.0,
    )


# ---------------------------------------------------------------- two-stage barge-in: duck on the device, hold here


class HoldClock(SystemClock):
    """The task's clock, stopped while the reply is held: the TTS's word timings (pts) and the transport's release of
    them follow the audio, so a held reply's captions, page-block cues and heard-word count wait with its sound."""

    def __init__(self):
        super().__init__()
        self.held_ns = 0
        self.hold_at: int | None = None

    def _raw(self) -> int:
        return super().get_time()

    def get_time(self) -> int:
        t = self._raw()
        if t == 0:
            return 0
        return (self.hold_at if self.hold_at is not None else t) - self.held_ns

    def hold(self) -> None:
        if self.hold_at is None:
            self.hold_at = self._raw()

    def release(self) -> None:
        if self.hold_at is not None:
            self.held_ns += self._raw() - self.hold_at
            self.hold_at = None


def _patch_audio_track() -> None:
    """The WebRTC track plays silence, without taking its queued audio, while `vc_hold` is set: the playhead holds and
    the transport's next write waits behind it (nothing is dropped; it plays on from there)."""
    from pipecat.transports.smallwebrtc import transport as swt

    track = swt.RawAudioTrack
    if getattr(track, "_vc_hold_patch", False):
        return
    orig = track.recv

    async def recv(self):
        # The box stood still: it plays on from where it was. Hurried after the clock, what is owed would arrive too late
        # to be heard, and count as heard.
        behind = time.time() - self._start - self._timestamp / self._sample_rate
        if self._timestamp > 0 and behind > 0.2:
            self._start += behind
        frame = await played(self)
        rec = getattr(self, "vc_tape", None)
        if rec is not None:
            try:
                rec.out(frame.to_ndarray().tobytes(), frame.sample_rate)
            except Exception:
                self.vc_tape = None
        return frame

    async def played(self):
        if not getattr(self, "vc_hold", False) or not self._auto_silence:
            return await orig(self)
        if self._timestamp > 0:
            wait = self._start + (self._timestamp / self._sample_rate) - time.time()
            if wait > 0:
                await asyncio.sleep(wait)
        if not getattr(self, "vc_hold", False):
            return await orig(self)
        import fractions

        from av import AudioFrame

        samples = np.zeros(self._samples_per_10ms, dtype=np.int16)
        frame = AudioFrame.from_ndarray(samples[None, :], layout="mono")
        frame.sample_rate = self._sample_rate
        frame.pts = self._timestamp
        frame.time_base = fractions.Fraction(1, self._sample_rate)
        self._timestamp += self._samples_per_10ms
        return frame

    track.recv = recv
    track._vc_hold_patch = True


def drop_queued(track) -> None:
    """A cut reply's last bit (up to 40 ms) still waits in the held track: it would sound as the hold ends."""
    q = getattr(track, "_chunk_queue", None)
    while q:
        _, done = q.popleft()
        if done is not None and not done.done():
            done.set_result(True)


class HeardUntil:
    """Up to when his sound has been listened to (monotonic seconds). A busy box listens late: the audio waits its turn,
    and "no voice yet" is then no silence. The audio's own length against the clock says how late, over the least
    lateness of the last WINDOW_SECS (audio lost on the way never comes, and is forgotten after that). Pure."""

    WINDOW_SECS = 10.0

    def __init__(self):
        self.got = 0.0
        self.offs: list[tuple[float, float]] = []  # (when, clock minus audio), least last kept in order

    def audio(self, secs: float, now: float) -> None:
        self.got += secs
        off = now - self.got
        while self.offs and self.offs[-1][1] >= off:
            self.offs.pop()
        self.offs.append((now, off))
        while now - self.offs[0][0] > self.WINDOW_SECS:
            self.offs.pop(0)

    def at(self, now: float) -> float:
        return min(now, self.got + self.offs[0][1]) if self.offs else now


class HoldRule:
    """When a held reply goes on (pure; tested in test_gate.py). His device ducked the voice (a sound over it) and the
    box holds the playhead; the box's word gate decides. A turn taken (his words) cuts it: `confirmed`. Else it goes on
    only once he is quiet: LISTENER_SECS after words that are him listening ("mm-hmm", "yeah": `backchannel`; "Oh" is
    also how "Oh wait, so ..." starts, and going on at that word spoke over the rest of his line), CONFIRM_SECS after a
    sound with no words (a cough, a chair, a keyboard: `unconfirmed`), on from where it held. Quiet is counted in sound
    listened to (`heard`, HeardUntil), not in time passed. Never longer than MAX_SECS, VOICE_MAX_SECS while he talks.
    A sound of his within AGAIN_SECS of going on holds it again (`again`): his device tells of a sound only once."""

    CONFIRM_SECS = 0.4
    LISTENER_SECS = 0.2
    MAX_SECS = 2.5
    VOICE_MAX_SECS = 8.0
    AGAIN_SECS = 3.0

    def __init__(self):
        self.since: float | None = None
        self.word_pending = False
        self.listener = False
        self.went_on: float | None = None

    def start(self, now: float) -> bool:
        if self.since is not None:
            return False
        self.since = now
        self.word_pending = self.listener = False
        return True

    def end(self, why: str, now: float) -> None:
        self.since = None
        self.went_on = now if why in ("backchannel", "unconfirmed") else None

    def again(self, now: float) -> bool:
        return self.since is None and self.went_on is not None and now - self.went_on < self.AGAIN_SECS

    def due(self, now: float, voice: bool, voice_off_at: float, heard: float | None = None) -> str | None:
        if self.since is None:
            return None
        if now - self.since >= (self.VOICE_MAX_SECS if voice else self.MAX_SECS):
            return "max"
        if voice or self.word_pending:
            return None
        quiet = (now if heard is None else heard) - max(self.since, voice_off_at)
        if quiet >= (self.LISTENER_SECS if self.listener else self.CONFIRM_SECS):
            return "backchannel" if self.listener else "unconfirmed"
        return None


class Hold(FrameProcessor):
    """After the transport: holds the reply's playhead while the box decides about a sound over it (HoldRule), and
    releases it — a cut (InterruptionFrame) drops what was held as usual."""

    def __init__(self, transport, clock: HoldClock, quiet: "Quiet", cues: "CueTrack | None" = None, call_id: str | None = None):
        super().__init__()
        self.transport = transport
        self.clock = clock
        self.quiet = quiet
        self.cues = cues
        self.call_id = call_id
        self.rule = HoldRule()
        self.heard = HeardUntil()  # his audio, as it comes past the VAD (Quiet)
        self.voice_off = -1e9  # when his voice last stopped, in sound listened to
        self.loop: asyncio.Task | None = None
        self.playout = 0.15  # the device's buffer + output delay (s), as it last reported

    def _track(self):
        return getattr(getattr(self.transport, "_client", None), "_audio_output_track", None)

    def start(self, playout_ms: float | None = None) -> None:
        if playout_ms is not None and 0 <= playout_ms < 2000:
            self.playout = playout_ms / 1000
            if self.cues is not None:
                self.cues.playout = self.playout
        g = self.quiet.gate
        if not g.bot:
            return  # nothing playing: nothing to hold
        if not self.rule.start(time.monotonic()):
            return
        t = self._track()
        if t is not None:
            t.vc_hold = True
        self.clock.hold()
        if self.cues is not None:
            self.cues.hold_at(time.time() - self.playout)
        jlog(ev="hold.start", call=self.call_id)
        if self.loop is None or self.loop.done():
            self.loop = asyncio.create_task(self._watch())

    def release(self, why: str) -> None:
        if self.rule.since is None:
            return
        ms = round((time.monotonic() - self.rule.since) * 1000)
        self.rule.end(why, time.monotonic())
        t = self._track()
        if t is not None:
            if why == "confirmed":
                drop_queued(t)
            t.vc_hold = False
        self.clock.release()
        if self.cues is not None and why != "confirmed":
            self.cues.hold_at(None)
        jlog(ev="hold.end", call=self.call_id, why=why, ms=ms)

    def listening(self) -> None:
        """His words so far are him listening: the reply goes on once he is quiet (HoldRule)."""
        self.rule.word_pending = False
        self.rule.listener = True

    def pending(self, on: bool) -> None:
        self.rule.word_pending = on

    def voice(self, on: bool, now: float) -> None:
        """His voice (the box's VAD): when it starts, a reply that just went on over a pause in his line holds again."""
        if not on:
            self.voice_off = self.heard.at(now)
        elif self.rule.again(now):
            self.start()

    async def _watch(self):
        while self.rule.since is not None:
            await asyncio.sleep(0.03)
            g = self.quiet.gate
            now = time.monotonic()
            why = self.rule.due(now, g.voice, self.voice_off, self.heard.at(now))
            if why:
                self.release(why)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            tape.event(self.call_id, "interrupt")
            self.release("confirmed")
        await self.push_frame(frame, direction)


# ---------------------------------------------------------------- small processors


class EchoBrain(FrameProcessor):
    """Step 1's brain: says back the last thing heard."""

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMContextFrame):
            msgs = frame.context.get_messages()
            last = next((m for m in reversed(msgs) if m.get("role") == "user"), None)
            text = last.get("content") if last else ""
            if isinstance(text, list):
                text = " ".join(p.get("text", "") for p in text if isinstance(p, dict))
            await self.push_frame(LLMFullResponseStartFrame())
            await self.push_frame(LLMTextFrame(f"You said: {text}" if text else "I heard nothing."))
            await self.push_frame(LLMFullResponseEndFrame())
        else:
            await self.push_frame(frame, direction)


class Gate:
    """When speech that isn't an answer to him (a finished job's result, a typed turn's reply) may start: only in a real
    gap. Never while he talks (his voice, before a word is transcribed too), never while his turn is still being
    endpointed, never while his exchange is open (his turn ended and its reply hasn't finished), never while the voice
    is speaking; then QUIET_SECS of all that. However long he goes on, it waits (Carl: "if I'm talking to it while the
    bar completes, I'm not interrupted"). Pure: frames and a clock in, idle() out (tested without a pipeline)."""

    QUIET_SECS = 1.2
    # An exchange whose reply never came back (cancelled by an interruption with no words) stops holding the gate.
    OWED_MAX_SECS = 90.0

    def __init__(self, now: float):
        self.voice = False  # his voice (VAD), from the first sound
        self.voice_off_at = -1e9  # when his voice last stopped
        self.user = False  # his turn: started on a word, ended by the turn model (endpointing in between)
        self.bot = False  # the voice's audio playing
        self.owed: float | None = None  # his turn ended at this time and its reply is not done
        self.user_turns = 0  # his turns so far (a result he talks over stops there)
        self.turn_at = -1e9  # when his last turn started (his first word)
        self.changed = now
        self.talking_until = -1e9  # his device heard a word of his (a call that does not listen itself)

    def on_frame(self, frame: Frame, now: float) -> None:
        if isinstance(frame, VADUserStartedSpeakingFrame):
            self.voice = True
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            self.voice = False
            self.voice_off_at = now
        elif isinstance(frame, UserStartedSpeakingFrame):
            self.user, self.owed = True, None
            self.user_turns += 1
            self.turn_at = now
        elif isinstance(frame, UserStoppedSpeakingFrame):
            self.user, self.owed = False, now
        elif isinstance(frame, BotStartedSpeakingFrame):
            self.bot = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self.bot = False
        else:
            return
        self.changed = now

    def reply_done(self, now: float) -> None:
        """The brain finished its reply to his turn (its audio may still be playing: `bot` covers that)."""
        self.owed, self.changed = None, now

    def idle(self, now: float) -> bool:
        owed = self.owed is not None and now - self.owed < self.OWED_MAX_SECS
        return not (self.voice or self.user or self.bot or owed or now < self.talking_until) and now - self.changed >= self.QUIET_SECS


class ResultFlow:
    """Transport continuity only: wait once per utterance, never replay an interrupted result."""

    def __init__(self):
        self.utt = None
        self.turns_at = 0

    def next(self, utt, user_turns: int) -> str:
        if utt is None or utt != self.utt:
            return "gate"
        return "go" if user_turns == self.turns_at else "drop"

    def started(self, utt, user_turns: int) -> None:
        self.utt, self.turns_at = utt, user_turns


class Quiet(FrameProcessor):
    """The Gate, fed from the pipeline: before the brain it sees him and the voice's audio; ReplyEnd (after the brain)
    tells it when a reply to him is complete."""

    def __init__(self):
        super().__init__()
        self.gate = Gate(time.monotonic())
        self.hold: "Hold | None" = None

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        now = time.monotonic()
        if self.hold is not None and isinstance(frame, InputAudioRawFrame):
            self.hold.heard.audio(len(frame.audio) / (2 * frame.num_channels * frame.sample_rate), now)
        self.gate.on_frame(frame, now)
        await self.push_frame(frame, direction)

    async def until_idle(self):
        while not self.gate.idle(time.monotonic()):
            await asyncio.sleep(0.1)

    async def say_piece(self, flow: ResultFlow, utt, text: str, task, speakable) -> None:
        """A speak-channel piece: a new result waits for a gap once; the rest of it follows at once (or not at all)."""
        act = flow.next(utt, self.gate.user_turns)
        if act == "drop":
            return
        user_turns = self.gate.user_turns
        if act == "gate":
            await self.until_idle()
        # LAST text dispatch, including continuation pieces: never rebind held text to a new turn.
        # A newer local human turn during the gap wait OR HTTP check also revokes the candidate.
        if not await speakable(utt) or self.gate.user_turns != user_turns:
            return
        if act == "gate":
            flow.started(utt, user_turns)
        await task.queue_frame(TTSSpeakFrame(text))


# Scribe's mark for room noise it half-heard: "Mm-hmm ..." (with the ellipsis) inside or before his words. Carl saying
# "Mm-hmm." himself has no ellipsis and is kept (FreshWordsStartStrategy treats it as listening).
NOISE_MARK = re.compile(r"(?:^|(?<=[\s\-–—]))(?:mm-?hmm|mhm|hmm)[,.]?\s*(?:\.\.\.|…)\s*", re.I)


def clean_noise(text: str) -> str:
    """His words without Scribe's noise marks ("Okay, so the reason- Mm-hmm ... if there's no negative cycle")."""
    out = NOISE_MARK.sub(" ", text)
    out = re.sub(r"\s{2,}", " ", out).strip()
    return out


class Deaf(FrameProcessor):
    """In the transcriber's place on a call that does not listen (call["hears"] False: his device puts his words in the
    text box and he sends them): his sound is kept (tape.py) and goes no further, so no turn, no hold and no interruption
    comes from it."""

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if not isinstance(frame, InputAudioRawFrame):
            await self.push_frame(frame, direction)


class SttWatch:
    """A line he said that never came back as words: his voice for MIN_SPEECH_SECS (VAD), then no partial or final
    transcript within WAIT_SECS of its end. Said once: "Sorry, I didn't catch that." — instead of silence, a 'thinking'
    that never ends, and a line lost from the chat (the roleplay, 2026-10-25: "Dude, don't spoil it." got no transcript
    at all from Scribe). Pure (tested in test_gate.py)."""

    MIN_SPEECH_SECS = 1.0
    WAIT_SECS = 2.5

    def __init__(self):
        self.voice_at: float | None = None
        self.heard = False
        self.due_at: float | None = None

    def voice_start(self, now: float) -> None:
        self.voice_at = now
        self.heard = False

    def voice_stop(self, now: float) -> None:
        if self.voice_at is not None and now - self.voice_at >= self.MIN_SPEECH_SECS and not self.heard:
            self.due_at = now + self.WAIT_SECS
        self.voice_at = None

    def words(self) -> None:
        self.heard = True
        self.due_at = None

    def due(self, now: float, bot_speaking: bool) -> bool:
        if self.due_at is not None and now >= self.due_at and not bot_speaking and self.voice_at is None:
            self.due_at = None
            return True
        return False


class QuietWords:
    """Words with no voice: the STT hears a line the VAD never marked as his voice (said softly, or as the call opened).
    The STT commits a line when the VAD says his voice stopped, so such a line was never committed, its turn never
    ended, and he waited in silence until he said something louder (his call of 2026-12-25: "Hello?" held 13 s; the
    same line on the test box, never answered). Once such words stay the same for STILL_SECS, they are his line. Pure
    (tested in test_gate.py)."""

    STILL_SECS = 0.7

    def __init__(self):
        self.voice = False
        self.text: str | None = None
        self.since = 0.0

    def on_voice(self, on: bool) -> None:
        # From his voice on, the VAD's own stop commits the line.
        self.voice, self.text = on, None

    def on_partial(self, text: str, now: float) -> None:
        w = " ".join(_words(text))
        if not self.voice and w and w != self.text:
            self.text, self.since = w, now

    def on_final(self) -> None:
        self.text = None

    def due(self, now: float) -> bool:
        if self.voice or self.text is None or now - self.since < self.STILL_SECS:
            return False
        self.text = None
        return True


class AfterStt(FrameProcessor):
    """Between Scribe and his turn: noise marks out of his words, and a line lost in STT said so (SttWatch).
    With VC_VOICE_TEST=1, POST /test/drop-transcripts {secs} (loopback) drops every transcript for that long: Scribe
    losing a whole line, on demand (tests only)."""

    MISSED = "Sorry, I didn't catch that."

    def __init__(self, quiet: "Quiet", stats: "CallStats | None" = None, call_id: str | None = None):
        super().__init__()
        self.quiet = quiet
        self.stats = stats
        self.call_id = call_id
        self.watch = SttWatch()
        self.soft = QuietWords()
        self.task: PipelineTask | None = None
        self.loop: asyncio.Task | None = None

    def start(self, task: "PipelineTask") -> None:
        self.task = task
        self.loop = asyncio.create_task(self._poll())

    async def _poll(self):
        while True:
            await asyncio.sleep(0.1)
            if self.soft.due(time.monotonic()):
                jlog(ev="stt.soft", call=self.call_id)
                if self.stats:
                    self.stats.voice_end(time.monotonic() - QuietWords.STILL_SECS)
                # To the STT only: commit what it heard (its final transcript then ends the turn).
                await self.push_frame(VADUserStoppedSpeakingFrame(stop_secs=VAD_STOP_SECS), FrameDirection.UPSTREAM)
            if self.task and self.watch.due(time.monotonic(), self.quiet.gate.bot):
                jlog(ev="stt.miss", call=self.call_id)
                await self.task.queue_frame(TTSSpeakFrame(self.MISSED))

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        now = time.monotonic()
        if isinstance(frame, (VADUserStartedSpeakingFrame, VADUserStoppedSpeakingFrame)):
            # His voice reaches only this side of his turn (the aggregator sends VAD upstream): the Gate hears it here
            # ("never while he talks, from the first sound" — downstream of the aggregator it never saw his voice).
            self.quiet.gate.on_frame(frame, now)
            if self.quiet.hold is not None:
                self.quiet.hold.voice(isinstance(frame, VADUserStartedSpeakingFrame), now)
        if isinstance(frame, VADUserStartedSpeakingFrame):
            tape.event(self.call_id, "voice.on")
            self.watch.voice_start(now)
            self.soft.on_voice(True)
            if self.stats:
                self.stats.add("vad")
        elif isinstance(frame, VADUserStoppedSpeakingFrame):
            tape.event(self.call_id, "voice.off")
            self.watch.voice_stop(now)
            self.soft.on_voice(False)
            if self.stats:
                self.stats.voice_end(now - VAD_STOP_SECS)
        elif isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)) and direction == FrameDirection.DOWNSTREAM:
            if time.monotonic() < TEST_DROP["until"]:
                return
            text = clean_noise(frame.text or "")
            if not text:
                return
            if text != frame.text:
                frame.text = text
            self.watch.words()
            if isinstance(frame, InterimTranscriptionFrame):
                self.soft.on_partial(text, now)
            else:
                self.soft.on_final()
        await self.push_frame(frame, direction)


class CallStats:
    """What one call's pipeline did, stage by stage, said once in its call.end line (voice-turns.jsonl). A call that
    stays silent (2026-11-19: connected, his mic moving, no reply and nothing in any log) then says where it stopped:
    no audio from the device (audio_in), audio but never his voice (vad), his voice but no words (partials / finals:
    the STT), words but no request (requests: the turn), a request but no audio out (tts_audio: the TTS), or a
    provider's own error (errors, at most MAX_ERRORS, the call's secrets cut out). Pure (tested in test_gate.py)."""

    STAGES = ("audio_in", "vad", "partials", "finals", "requests", "text", "replies", "speak", "tts_audio", "bot_spoke")
    MAX_ERRORS = 5

    def __init__(self, secrets: tuple = ()):
        self.tape: tape.Tape | None = None
        self.track = lambda: None  # the WebRTC track the voice plays on, once there is one
        self.n = {k: 0 for k in self.STAGES}
        self.mic_peak = 0  # the loudest sample his device sent (0-32767): a silent mic and a quiet room differ
        self.errors: list[dict] = []
        self.at: dict[str, float] = {}  # the current reply's moments (reply_stages)
        self.ended_at = self.final_at = 0.0
        self._secrets = [s for s in secrets if isinstance(s, str) and len(s) >= 4]

    def add(self, stage: str, k: int = 1) -> None:
        self.n[stage] += k
        now = time.monotonic()
        if stage == "finals":
            self.final_at = now
        elif stage == "requests":
            self.at = {"voice_end": self.ended_at or now, "final": self.final_at or now, "request": now}
        elif stage in ("text", "tts_audio") and "request" in self.at:
            self.at.setdefault(stage, now)

    def voice_end(self, at: float) -> None:
        """His last sound (the VAD's stop, less the silence it waited)."""
        self.ended_at = at

    def reply_stages(self) -> dict | None:
        """The reply starts sounding: each stage's end in ms from his last sound, once per request."""
        t = self.at
        if "request" not in t or "spoke" in t:
            return None
        t["spoke"] = time.monotonic()
        return {k: round((v - t["voice_end"]) * 1000) for k, v in t.items() if k != "voice_end"}

    def error(self, where: str, message: str) -> None:
        if len(self.errors) >= self.MAX_ERRORS:
            return
        text = str(message)
        for s in self._secrets:
            text = text.replace(s, "***")
        e = {"where": where, "error": text[:200]}
        if e not in self.errors:  # a reconnect loop repeats itself: each distinct error once
            self.errors.append(e)

    def silent_at(self) -> str | None:
        """The first stage nothing reached, when the call never spoke (None: it spoke). "vad" also covers a call he
        never talked in."""
        n = self.n
        if n["bot_spoke"]:
            return None
        if not n["audio_in"]:
            return "audio_in"
        if not n["vad"]:
            return "vad"
        if not (n["partials"] or n["finals"]):
            return "stt"
        if not n["requests"] and not n["speak"]:
            return "turn"
        return "tts"

    def summary(self) -> dict:
        return {**self.n, "mic_peak": self.mic_peak, "silent_at": self.silent_at(), "errors": self.errors}


class StageCount(FrameProcessor):
    """Counts the frames of the given kinds passing downstream into CallStats; passes everything on."""

    def __init__(self, stats: CallStats, kinds: dict, call_id: str | None = None):
        super().__init__()
        self.call_id = call_id
        self.stats = stats
        self.kinds = kinds

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            for kind, stage in self.kinds.items():
                if isinstance(frame, kind):
                    self.stats.add(stage)
                    if stage == "bot_spoke" and (ms := self.stats.reply_stages()):
                        jlog(ev="reply.stages", call=self.call_id, ms=ms)
                    if self.stats.tape is not None:
                        try:
                            self._keep(stage, frame)
                        except Exception as e:  # the call goes on without its record
                            self.stats.tape = None
                            logger.warning(f"the call's recording stopped: {type(e).__name__}: {e}")
                    if stage == "audio_in" and frame.audio:
                        self.stats.mic_peak = max(self.stats.mic_peak, int(np.abs(np.frombuffer(frame.audio, dtype=np.int16).astype(np.int32)).max()))
                    break
        await self.push_frame(frame, direction)

    def _keep(self, stage: str, frame: Frame) -> None:
        """The call's recording (tape.py)."""
        rec = self.stats.tape
        if stage == "audio_in":
            track = self.stats.track()
            if track is not None and getattr(track, "vc_tape", None) is not rec:
                track.vc_tape = rec
            rec.mic(frame.audio, frame.sample_rate)
        elif stage in ("partials", "finals"):
            rec.event("partial" if stage == "partials" else "final", text=frame.text)
        elif stage == "requests":
            rec.event("sent", text=_line_sent(frame))
        elif stage == "text":
            rec.event("reply.text", text=frame.text)
        elif stage in ("replies", "bot_spoke"):
            rec.event("reply.end" if stage == "replies" else "reply.sounds")


def _line_sent(frame) -> str:
    """The words of his a request carries (its newest line)."""
    last = next((m for m in reversed(frame.context.get_messages()) if m.get("role") == "user"), None)
    c = (last or {}).get("content") or ""
    return c if isinstance(c, str) else " ".join(p.get("text", "") for p in c if isinstance(p, dict))


def turn_settled(voice: bool, voice_off_at: float, now: float, settle: float) -> bool:
    """His turn is really over: his voice off, and off for `settle` (a pause between his sentences is shorter)."""
    return not voice and now - voice_off_at >= settle


class ReplyHold(FrameProcessor):
    """A reply to him starts only once his turn is really over: his voice quiet for SETTLE_SECS. In a monologue the
    turn model ends his turn at each sentence, and the reply to half a thought started in his next breath (the
    roleplay's 38-s monologue: replies began inside his pauses and were barged out within 0.8 s). Held, the reply is
    dropped by the interruption his next words bring; if he has really stopped, it plays (it is ready by then anyway:
    the reply takes ~1.5 s, the settle ends 1.0 s after his last sound). Never longer than MAX_HOLD_SECS."""

    SETTLE_SECS = 0.8
    MAX_HOLD_SECS = 6.0
    HELD = (LLMFullResponseStartFrame, LLMTextFrame, LLMFullResponseEndFrame)

    def __init__(self, quiet: "Quiet"):
        super().__init__()
        self.quiet = quiet
        self.q: list[Frame] = []
        self.since: float | None = None
        self.loop: asyncio.Task | None = None

    def settled(self, now: float) -> bool:
        g = self.quiet.gate
        return turn_settled(g.voice, g.voice_off_at, now, self.SETTLE_SECS)

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            if self.q:
                jlog(ev="reply.dropped", frames=len(self.q))
            self.q.clear()
            self.since = None
        elif direction == FrameDirection.DOWNSTREAM and isinstance(frame, self.HELD) and (self.q or not self.settled(time.monotonic())):
            self.q.append(frame)
            self.since = self.since or time.monotonic()
            if self.loop is None or self.loop.done():
                self.loop = asyncio.create_task(self._drain())
            return
        await self.push_frame(frame, direction)

    async def _drain(self):
        while self.q:
            await asyncio.sleep(0.05)
            now = time.monotonic()
            if self.q and (self.settled(now) or (self.since is not None and now - self.since >= self.MAX_HOLD_SECS)):
                held, self.q, self.since = self.q, [], None
                for f in held:
                    await self.push_frame(f, FrameDirection.DOWNSTREAM)


class ReplyEnd(FrameProcessor):
    """After the brain: a reply to him is complete (its text; the audio is the Gate's `bot`)."""

    def __init__(self, quiet: Quiet):
        super().__init__()
        self.quiet = quiet

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, LLMFullResponseEndFrame) and direction == FrameDirection.DOWNSTREAM:
            self.quiet.gate.reply_done(time.monotonic())
        await self.push_frame(frame, direction)


class SpeechCut(FrameProcessor):
    """Below the brain, above the TTS: where the speak channel's interrupt stops the voice. Queued at the task, that
    interruption ran down the whole pipeline: it cancelled the brain's request in flight (his line, before a word of its
    reply came back: brain.jsonl turn.cut spokenChars 0) and reset his turn while it was being heard. From here it stops
    only what is being said and queued to be said. Never the brain's reply while it streams: that reply answers his
    newest line (an interruption here made the TTS drop the rest of it), and his own barge-in stops it the usual way."""

    def __init__(self):
        super().__init__()
        self.replying = False

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, LLMFullResponseStartFrame):
                self.replying = True
            elif isinstance(frame, (LLMFullResponseEndFrame, InterruptionFrame)):
                self.replying = False
        await self.push_frame(frame, direction)

    async def cut(self) -> None:
        if self.replying:
            return
        await self.push_frame(InterruptionFrame(), FrameDirection.DOWNSTREAM)


# A page block's place in the speech (server/voiceBrain.ts cueMark): never said, cued as the voice reaches it.
CUE_MARK = re.compile("\u27E6c(\\d+)\u27E7")


def spoken_words(text: str) -> list[str]:
    """Words as the box counts them (server/voiceBrain.ts spokenWords): what has a letter or a digit (a pause tag the
    voice is given is not one)."""
    return [w for w in BREAK_TAG.sub(" ", text).split() if any(ch.isalnum() for ch in w) and not (w.startswith("<") or "=" in w or w.endswith("/>"))]


# A pause after every PAUSE_EVERY sentences: a gap he can come in at
# (the bench: one answer talked 70 s without one; Carl asks a chance at least every two sentences or 15 s).
PAUSE_EVERY = 2
# ... and at least this many words since the last one (two short sentences are one breath).
PAUSE_WORDS = 20
PAUSE_TAG = '<break time="1.1s" />'
BREAK_TAG = re.compile(r"<break\b[^>]*/?>")


def split_pause(text: str) -> tuple[str, float]:
    """A piece without its pause tags, and the seconds of silence they ask for."""
    secs = sum(float(m) for m in re.findall(r'<break\b[^>]*?time="([\d.]+)s"', text))
    return BREAK_TAG.sub("", text), secs


class CueTrack:
    """A page's blocks in step with the voice. `pre` (just before the TTS) takes each cue mark out of the text and notes
    after how many words it falls; `post` (after the transport, where the TTS's word frames come out as each word starts
    playing) counts the words played and tells the box a cue when the word before it reaches his device (POST .../cue {cue}). An
    interruption drops the cues not reached and tells the box how many words were heard ({cut: {words}}); both counts
    start again from there. Pure counting (tested in test_gate.py); `send` does the posting."""

    def __init__(self, send=None, gaps=True):
        self.send = send
        self.gaps = gaps  # he comes in by talking: leave him gaps to do it in
        self.words_in = 0
        self.words_out = 0
        self.pending: list[tuple[int, int]] = []  # (words before it, cue id)
        self.sentences = 0  # since the last pause (paced)
        self.words_since = 0
        # Heard-only: when each word since the last cut started playing here (wall clock), the device's delay behind
        # that (its jitter buffer and output, as it reports it), and the moment its duck took the sound away.
        self.times: list[float] = []
        self.playout = 0.0
        self.heard_before: float | None = None
        # Captions: the words told to the box (said_now), and the cut count (a late caption of an earlier count is dropped).
        self.said_sent = 0
        self.epoch = 0
        self.pre = _CuePre(self)
        self.post = _CuePost(self)

    def paced(self, text: str) -> str:
        """The text with a pause after every PAUSE_EVERY sentences (counted across the pieces of the reply)."""
        if not self.gaps:
            return text
        ends = len(re.findall(r"[.!?](?:[\"')\]]*)(?=\s|$)", text))
        self.words_since += len(spoken_words(text))
        if not ends:
            return text
        self.sentences += ends
        if self.sentences >= PAUSE_EVERY and self.words_since >= PAUSE_WORDS:
            self.sentences = 0
            self.words_since = 0
            return text.rstrip() + " " + PAUSE_TAG + " "
        return text

    def strip(self, text: str) -> str:
        """The text the TTS gets; its cues are noted at their word positions."""
        out, at = [], 0
        for m in CUE_MARK.finditer(text):
            before = text[at:m.start()]
            out.append(before)
            self.words_in += len(spoken_words(before))
            self.pending.append((self.words_in, int(m.group(1))))
            at = m.end()
        rest = text[at:]
        self.words_in += len(spoken_words(rest))
        out.append(rest)
        return "".join(out)

    def played(self, text: str) -> list[int]:
        """Words now starting to play: the cues reached (in order). A cue is reached with the word before it (the word
        that introduces it: "here's the comparison:" brings its table), one at the start with the first word."""
        n = len(spoken_words(text))
        if not n:
            return []
        self.words_out += n
        self.times.extend([time.time()] * n)
        return self._due(self.words_out)

    def hold_at(self, t: float | None) -> None:
        """His device ducked the voice at `t` (wall clock, its playout delay taken off): words starting after that were
        not heard, if this turns into a cut. None: the reply went on (the hold was released)."""
        self.heard_before = t

    def finished(self) -> list[int]:
        """The voice stopped: cues after its last word (a block at the reply's end) are reached too."""
        return self._due(self.words_out)

    def _due(self, upto: int) -> list[int]:
        due = [c for w, c in self.pending if w <= upto]
        self.pending = [(w, c) for w, c in self.pending if w > upto]
        return due

    def cut(self) -> dict:
        """Interrupted: what was heard (words that started playing on his device before his duck, or before now less
        its playout delay); the rest never plays."""
        limit = self.heard_before if self.heard_before is not None else time.time() - self.playout
        heard = sum(1 for t in self.times if t <= limit)
        out = {"words": heard, "sent": self.words_out, "pending": len(self.pending)}
        self.pending = []
        self.words_out = 0
        self.said_sent = 0
        self.times = []
        self.heard_before = None
        self.epoch += 1
        return out

    def _fire(self, body: dict) -> None:
        if self.send:
            asyncio.create_task(self.send(body))

    def said_now(self) -> dict | None:
        """Captions: the words played so far (since the last cut), told to the box once his device plays them: a word's
        frame comes out here as its sound starts here (ElevenLabs: its own word timing; Kokoro: the clause's text after
        its audio), and his device plays it `playout` later. Never sooner: the chat must not show a word before he hears
        it. A cut meanwhile drops it (the count started again; the cut says what he heard)."""
        if self.words_out <= self.said_sent:
            return None
        self.said_sent = self.words_out
        return {"said": self.words_out, "at": time.time() + self.playout}

    def _fire_heard(self, body: dict) -> None:
        if not self.send:
            return
        epoch, delay = self.epoch, self.playout

        async def later() -> None:
            if delay > 0:
                await asyncio.sleep(delay)
            if self.epoch == epoch:
                await self.send(body)

        asyncio.create_task(later())


class _CuePre(FrameProcessor):
    def __init__(self, track: CueTrack):
        super().__init__()
        self.track = track

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, InterruptionFrame):
            self.track.pending = []
            self.track.words_in = 0
            self.track.sentences = 0
            self.track.words_since = 0
        elif direction == FrameDirection.DOWNSTREAM and isinstance(frame, (LLMTextFrame, TTSSpeakFrame)):
            text = self.track.strip(frame.text or "")
            if text.strip():
                text = self.track.paced(text)
            if text != frame.text:
                if not text.strip():
                    return  # only a cue: nothing to say
                frame.text = text
        await self.push_frame(frame, direction)


class _CuePost(FrameProcessor):
    def __init__(self, track: CueTrack):
        super().__init__()
        self.track = track

    async def process_frame(self, frame: Frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM:
            if isinstance(frame, TTSTextFrame):
                for c in self.track.played(frame.text or ""):
                    jlog(ev="cue", cue=c)
                    self.track._fire_heard({"cue": c, "at": time.time() + self.track.playout})
                # The words played so far (since the last cut): the chat's captions follow the voice word by word.
                said = self.track.said_now()
                if said:
                    self.track._fire_heard(said)
            elif isinstance(frame, BotStoppedSpeakingFrame):
                for c in self.track.finished():
                    jlog(ev="cue", cue=c, end=True)
                    self.track._fire({"cue": c, "at": time.time()})
            elif isinstance(frame, InterruptionFrame):
                cut = self.track.cut()
                if cut["sent"] or cut["pending"]:
                    jlog(ev="cue.cut", **cut)
                self.track._fire({"cut": {**cut, "at": time.time()}})
        await self.push_frame(frame, direction)


def cue_sender(call: dict):
    """POSTs a cue or a cut to the box (loopback, the call's token); never holds up a frame."""
    url = f"{call['base']}/api/v1/brain/call/{call['id']}/cue"
    headers = {"Authorization": f"Bearer {call['token']}"}
    state: dict = {}

    async def send(body: dict) -> None:
        try:
            if state.get("s") is None or state["s"].closed:
                state["s"] = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5))
            async with state["s"].post(url, json=body, headers=headers) as r:
                await r.read()
        except Exception as e:  # the box restarted: that stroke is lost, the call goes on
            logger.warning(f"cue: {e}")

    async def close() -> None:
        if state.get("s") is not None:
            await state["s"].close()

    send.close = close  # type: ignore[attr-defined]
    return send


async def end_on_box(call: dict, lost: bool = False) -> None:
    if not call.get("base"):
        return
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as s:
            await s.post(f"{call['base']}/api/v1/brain/call/{call['id']}/end", json={"lost": lost}, headers={"Authorization": f"Bearer {call['token']}"})
    except Exception as e:
        logger.warning(f"ending the call on the box: {e}")


async def speak_channel(call: dict, task: PipelineTask, quiet: Quiet, cut=None, hold: "Hold | None" = None):
    """The conversation's speech outside a request (typed turns, results): said when both are quiet. `cut` stops what the
    voice is saying (SpeechCut.cut, below the brain); without one (tests), an interruption queued at the task."""

    async def stop():
        if cut is not None:
            await cut()
        else:
            await task.queue_frame(InterruptionFrame())

    url = f"{call['base']}/api/v1/brain/call/{call['id']}/speak"
    headers = {"Authorization": f"Bearer {call['token']}"}
    flow = ResultFlow()
    while True:
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=None, sock_read=60)) as s:
                async with s.get(url, headers=headers) as r:
                    if r.status != 200:
                        logger.warning(f"speak channel: HTTP {r.status}")
                        return
                    async def speakable(utt):
                        # Fail closed, including missing utterance, replaced/ended call and unavailable server.
                        if type(utt) is not int:
                            return False
                        try:
                            async with s.get(f"{url}able/{utt}", headers=headers, timeout=aiohttp.ClientTimeout(total=5)) as fresh:
                                return fresh.status == 200 and (await fresh.json()).get("speak") is True
                        except Exception:
                            return False

                    # Only transport buffering: one serial consumer preserves piece order. Keep reading SSE
                    # while it waits for quiet, so a native interrupt reaches Pipecat immediately, not after TTS.
                    pending = asyncio.Queue()

                    async def say_pending():
                        while True:
                            msg = await pending.get()
                            try:
                                await quiet.say_piece(flow, msg.get("utt"), msg["text"], task, speakable)
                            finally:
                                pending.task_done()

                    async with asyncio.TaskGroup() as group:
                        consumer = group.create_task(say_pending())
                        try:
                            async for raw in r.content:
                                line = raw.decode("utf8").strip()
                                if not line.startswith("data:"):
                                    continue
                                msg = json.loads(line[5:])
                                if isinstance(msg.get("talking"), (int, float)):
                                    quiet.gate.talking_until = time.monotonic() + msg["talking"]
                                    continue
                                if isinstance(msg.get("tape"), dict):
                                    t = dict(msg["tape"])
                                    ev, at = str(t.pop("ev", ""))[:40], t.pop("at", None)
                                    if ev:
                                        tape.event(call["id"], ev, laptopAt=at, **{k: v for k, v in t.items() if k != "call_id"})
                                    continue
                                if "hold" in msg:
                                    # His device ducked the voice (a sound over it): hold the playhead while the word
                                    # gate decides. "confirm": a click or a key on his device while it is held cuts it.
                                    if hold is not None and msg["hold"] is True:
                                        hold.start(msg.get("playoutMs"))
                                    elif msg["hold"] == "confirm" and hold is not None and hold.rule.since is not None:
                                        jlog(ev="hold.confirm", call=call["id"], by=msg.get("by"))
                                        await task.queue_frame(InterruptionFrame())
                                    continue
                                if msg.get("interrupt") is True:
                                    # Cancel the held piece (including an in-flight freshness check) and the
                                    # transport continuity. Pipecat owns cancellation of already queued audio.
                                    consumer.cancel()
                                    await asyncio.gather(consumer, return_exceptions=True)
                                    flow.started(None, quiet.gate.user_turns)
                                    while not pending.empty():
                                        pending.get_nowait()
                                        pending.task_done()
                                    await stop()
                                    consumer = group.create_task(say_pending())
                                elif msg.get("text"):
                                    await pending.put(msg)
                        finally:
                            consumer.cancel()
                            flow.started(None, quiet.gate.user_turns)
                            await stop()
        except asyncio.CancelledError:
            return
        except Exception as e:  # the server restarted: reconnect
            logger.warning(f"speak channel: {e}")
            await asyncio.sleep(2)


# ---------------------------------------------------------------- one call


def _words(text: str) -> list[str]:
    return re.sub(r"[^\w\s']", " ", text.lower()).split()


# Sounds a listener makes while the other one talks: never a reason to stop the reply.
BACKCHANNEL = {"mm", "hmm", "mhm", "mmhmm", "uh", "huh", "um", "ah", "oh", "yeah", "yep", "yes", "ok", "okay", "right", "sure", "cool", "got", "it", "i", "see"}
# One word that takes the turn even alone while the reply plays: he wants it to stop or he is asking.
TAKES_TURN = {"stop", "wait", "no", "nope", "hold", "hang", "pause", "sorry", "what", "why", "how", "where", "which", "who", "when", "excuse"}


# How the STT spells a listener's sound ("MM hump.", "Mmm, hum.", "Uh-huh", "Mhmm"): hums and grunts, not words. Their
# spellings missed the list above, so two of them took the turn and cut the reply (the probe bench, 2026-12-02: 6 of 22).
HUM = re.compile(r"^(?:m+|h?m+h*m*|m+h+m+|u+h*m*|u+h+u+h*|h+u+m+p?h?|hu+h+|a+h+|o+h+|e+h+|ye+a*h*|ya+h*|yu+p|ok+a*y*|k+|mkay|hm+p?)$")
# Two-word listener lines the STT also makes of a hum or a nod ("Yeah, fine.", "Okay, good.").
LISTENER_WORDS = {"fine", "good", "nice", "great", "alright", "gotcha", "true", "exactly", "totally", "makes", "sense", "uh-huh"}


def backchannel_word(w: str) -> bool:
    return w in BACKCHANNEL or w in LISTENER_WORDS or bool(HUM.match(w))


def listener_sound(text: str, final: bool) -> str | None:
    """While the reply plays: "listening" for his backchannel ("mm-hmm", "yeah", "okay") and for one stray word that is
    neither a question nor one of TAKES_TURN (a "mm-hmm" the STT heard as "Adam." stopped the reply and restarted it:
    the live-agency bench, 2026-12-01); "wait" for a single word still being heard (the next word decides); None: his
    turn. A question ("What?", "Why?") or two words of anything else take the turn."""
    w = _words(text)
    if not w:
        return None
    if len(w) <= 3 and "?" not in text and all(backchannel_word(x) for x in w):
        return "listening"
    if set(w) <= BACKCHANNEL:
        return "listening"
    if len(w) == 1 and "?" not in text and w[0] not in TAKES_TURN:
        return "listening" if final else "wait"
    return None



# A last word that leaves a sentence open, whatever full stop the transcript puts after it ("Wait there. Uh.").
_OPEN_WORD = re.compile(
    r"\b(?:and|or|but|so|the|a|an|of|to|in|on|with|for|that|which|then|because|if|is|are|my|your|its|this|um|uh|er|erm|hmm|"
    r"like|well|okay|as|at|from|by|about|than|when|while|i|we|you|it's|i'm|i mean|you know)\W*$", re.I)


def line_end(text: str) -> str:
    """How the transcript of his words ends: "open" (it trails off: "I was just...", "my, uh-"), "closed" (a finished
    sentence), or "" (it does not say)."""
    t = text.strip()
    if re.search(r"(?:\.\.\.|\u2026|[-\u2013\u2014,])\W*$", t):
        return "open"
    return "closed" if re.search(r"[.!?][\"')\]]*$", t) and not _OPEN_WORD.search(t) else ""


class TurnEnd(TurnAnalyzerUserTurnStopStrategy):
    """When his turn is over: Smart Turn's verdict on how he sounded, and the transcript's on what he said.

    Smart Turn is asked once, 0.2 s into his silence, and a finished question it was only half sure of (over HALF_SURE)
    then waited out 3 s of silence. When his words are a finished sentence it is asked again AGAIN_SECS later: with that
    much more silence it is usually sure. And a line it calls finished that trails off in words ("And it's like...")
    waits for its rest. On 852 labelled recordings (public Smart Turn test set): finished lines left waiting 36 -> 23 of
    402, unfinished ones answered 42 -> 39 of 450. A shorter wait for every line cuts into his ordinary thinking pauses (1.5 s was tried)."""

    HALF_SURE = 0.2
    AGAIN_SECS = 0.8

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._p: float | None = None  # Smart Turn's probability at his last pause; None once the silence itself ends it
        self._again: asyncio.Task | None = None

    async def _handle_prediction_result(self, result):
        self._p = result.probability if result else None
        await super()._handle_prediction_result(result)

    async def _discard_pending_end_of_turn(self):
        self._p = None
        if self._again:
            task, self._again = self._again, None
            await self.task_manager.cancel_task(task)
        await super()._discard_pending_end_of_turn()

    async def cleanup(self):
        await self._discard_pending_end_of_turn()
        await super().cleanup()

    async def _ask_again(self):
        await asyncio.sleep(self.AGAIN_SECS)
        state, _ = await self._turn_analyzer.analyze_end_of_turn()
        self._again = None  # before the turn ends: ending it cancels what is pending
        if state == EndOfTurnState.COMPLETE:
            self._turn_complete = True
            await super()._maybe_trigger_user_turn_stopped()

    async def _maybe_trigger_user_turn_stopped(self):
        if self._p is not None and self._transcript_finalized and not self._vad_user_speaking:
            end = line_end(self._text)
            if end == "open" and self._turn_complete:
                self._turn_complete = False
                self._turn_analyzer._speech_triggered = True  # its verdict ended its count of the silence: the 3 s run again
            elif end == "closed" and not self._turn_complete and self._p > self.HALF_SURE and not self._again:
                self._again = self.task_manager.create_task(self._ask_again(), f"{self}::_ask_again")
        await super()._maybe_trigger_user_turn_stopped()


class FreshWordsStartStrategy(MinWordsUserTurnStartStrategy):
    """MinWords, minus the echo of the line that just ended a turn, and minus backchannel over a reply.

    ElevenLabs can deliver the last partial of a line just after committing it. Pipecat counts that partial as new
    speech: a new turn starts, and its interruption cancels the reply's request before it reaches the box, so the
    question is lost without a word (seen 2026-10-23: "what's seven times eight plus three?" committed, the turn
    stopped, a 7-word partial 2 ms later started a new turn and the request died after 39 ms). A partial whose words
    all belong to the last committed line, within ECHO_SECS of it, is not a new turn.

    While the reply is playing (or paused under REPLY_GAP_SECS), "mm-hmm", "yeah", "okay" alone are him listening, not taking the turn: they used to cut
    the reply and then, with nothing to answer, the turn ended empty and he heard nothing (the 30-minute session, twice:
    "And why does that matter for-" answered, then "Mm-hmm." stopped it). More words than that still interrupt.
    """

    ECHO_SECS = 1.5
    # A pause inside a reply (between two sentences, a page block's place) is still the reply: a "mm-hmm" in it is him
    # listening too (the simulated lecture, 2026-11-27: "Mm-hmm." 0.3 s into such a gap was taken as his turn and cut
    # the lecture off at word 17 of 64).
    REPLY_GAP_SECS = 1.0

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._last: set[str] = set()
        self._last_at = 0.0
        self._bot_quiet_at = -1e9

    def listening(self) -> bool:
        """The reply is playing, or paused a moment ago."""
        return self._bot_speaking or time.monotonic() - self._bot_quiet_at < self.REPLY_GAP_SECS

    async def process_frame(self, frame: Frame) -> ProcessFrameResult:
        if isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_quiet_at = time.monotonic()
        if isinstance(frame, TranscriptionFrame):
            self._last = set(_words(frame.text))
            self._last_at = time.monotonic()
        if isinstance(frame, (TranscriptionFrame, InterimTranscriptionFrame)):
            w = _words(frame.text)
            heard = listener_sound(frame.text, isinstance(frame, TranscriptionFrame)) if self.listening() else None
            hold = getattr(self, "hold", None)
            if heard == "listening":
                if hold is not None:
                    hold.listening()
                await self.trigger_reset_aggregation()
                return ProcessFrameResult.CONTINUE
            if heard == "wait":
                if hold is not None:
                    hold.pending(True)
                return ProcessFrameResult.CONTINUE
            if isinstance(frame, InterimTranscriptionFrame) and self._last and time.monotonic() - self._last_at < self.ECHO_SECS:
                if w and set(w) <= self._last:
                    return ProcessFrameResult.CONTINUE
        return await super().process_frame(frame)


def user_aggregator_params(vad_analyzer) -> LLMUserAggregatorParams:
    """One native endpointing policy, shared by the call and provider-free frame tests."""
    return LLMUserAggregatorParams(
        vad_analyzer=vad_analyzer,
        # A turn (and an interruption of a reply) starts on a WORD, never on sound alone: keyboard clacks, a
        # cough or a chair are not Carl talking (the ground-truths audit). The reply goes silent at once on his
        # device anyway (src/voiceBrainClient.ts barge-in); this is the box's stop and the turn. A late transcript
        # that would repeat his last words is caught by the server's re-ask guard, and a late partial of the line that just
        # ended never starts a turn (FreshWordsStartStrategy). Stop: Smart Turn v3 and his words (TurnEnd).
        user_turn_strategies=UserTurnStrategies(
            start=[FreshWordsStartStrategy(min_words=1, use_interim=True)], stop=[TurnEnd(turn_analyzer=LocalSmartTurnAnalyzerV3())]),
        # A browser that stops sending in silence (a muted or digitally silent track, Opus DTX) leaves the VAD
        # "speaking" until this idle timeout forces a stop: Pipecat's default 1.0 s added a second to every
        # such turn (measured: speech end → the box's VAD stop 1.0–1.1 s late from Edge). Treat 0.25 s of no
        # audio as silence.
        audio_idle_timeout=AUDIO_IDLE_SECS,
        # A 1.5 s override forced unfinished thoughts into separate requests during ordinary
        # thinking pauses. Restore the native watchdog: Smart Turn COMPLETE still dispatches
        # immediately once its transcript is ready; INCOMPLETE can continue as one turn.
        # Tradeoff: misclassified complete questions (previously 5/24) can wait longer again.
        # Smart Turn also bounds continuously received silence at its native 3 s; the 5 s
        # controller watchdog covers DTX/no further audio, resetting on resumed speech/text.
        user_turn_stop_timeout=TURN_STOP_TIMEOUT_SECS,
        # A turn that ends with no words (a noise that only interrupted) is never answered: Pipecat's default
        # re-asks the LLM with the context unchanged, which here would send his previous line to pi a second
        # time (a double answer). The interrupted reply's words still come, on the speak channel.
        empty_user_turn=None,
    )


class Ears:
    """The next call's VAD and turn models, loaded ahead: a call opened its models and imported its speech services after
    his device had connected, so for 2-7 s (27 s swapped out) he talked to a call that did not hear yet. Kept in use
    while no call runs, so the box does not page them out."""

    KEEP_SECS = 20.0

    def __init__(self):
        self.spare: LLMUserAggregatorParams | None = None
        self.lock = threading.Lock()

    @staticmethod
    def make() -> LLMUserAggregatorParams:
        return user_aggregator_params(SileroVADAnalyzer(params=VADParams(start_secs=VAD_START_SECS, stop_secs=VAD_STOP_SECS)))

    def exercise(self) -> None:
        """Run both models once on silence (their pages stay in memory; the VAD's state is left as new)."""
        with self.lock:
            p = self.spare
            if p is None:
                return
            p.vad_analyzer._model(np.zeros(512, dtype=np.float32), 16000)
            p.vad_analyzer._model.reset_states()
            for s in p.user_turn_strategies.stop or []:
                a = getattr(s, "_turn_analyzer", None)
                if hasattr(a, "_predict_endpoint"):
                    a._predict_endpoint(np.zeros(16000, dtype=np.float32))

    def refill(self) -> None:
        if self.spare is None:
            self.spare = self.make()
        self.exercise()

    async def take(self) -> LLMUserAggregatorParams:
        # Loading is off the event loop: 2026-11-19 this process was swapped out and a call's setup took 27 s; loaded in
        # the loop, nothing else (the device's ICE, /health) is answered meanwhile.
        if self.spare is None:
            return await asyncio.to_thread(self.make)
        # Not while the keep-warm run is in it (a few ms).
        await asyncio.to_thread(self.lock.acquire)
        try:
            p, self.spare = self.spare, None
        finally:
            self.lock.release()
        return p or await asyncio.to_thread(self.make)

    def refill_soon(self) -> None:
        self.refilling = asyncio.create_task(asyncio.to_thread(self.refill))

    async def keep(self) -> None:
        while True:
            await asyncio.sleep(self.KEEP_SECS)
            if RUNS:
                continue  # a live call has the CPU; the next one's ears are made after it
            try:
                await asyncio.to_thread(self.refill)
            except Exception as e:
                logger.warning(f"the next call's models: {type(e).__name__}: {e}")


EARS = Ears()


async def first_request() -> None:
    """One request to a stand-in on loopback, through the client a call uses: its first one loads some 80 modules, which
    held a call's first reply for 0.5 s on a quiet box and 2-6 s on a busy one."""

    async def answer(r: asyncio.StreamReader, w: asyncio.StreamWriter) -> None:
        await r.readuntil(b"\r\n\r\n")
        chunk = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "pi", "choices": [{"index": 0, "delta": {"content": "ok"}, "finish_reason": "stop"}]}
        body = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode()
        w.write(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\ncontent-length: %d\r\n\r\n" % len(body) + body)
        await w.drain()
        w.close()

    server = await asyncio.start_server(answer, "127.0.0.1", 0)
    async with server:
        base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        client = make_brain({"token": "warm", "base": base})._client
        async for _ in await client.chat.completions.create(model="pi", messages=[{"role": "user", "content": "x"}], stream=True, timeout=10):
            pass
        await client.close()


def preload() -> None:
    """Before "[voice ready]": everything a call needs from disk (its services' modules, its models)."""
    if BRAIN == "pi":
        try:
            asyncio.run(first_request())
        except Exception as e:  # only the head start is lost
            logger.warning(f"the first request ahead of a call: {type(e).__name__}: {e}")
    import cryptography.hazmat.primitives.serialization.ssh  # noqa: F401  (the connection's DTLS)
    if STT in ("auto", "elevenlabs"):
        import pipecat.services.elevenlabs.stt  # noqa: F401
    if TTS in ("auto", "elevenlabs"):
        import pipecat.services.elevenlabs.dialogue.tts  # noqa: F401
    EARS.refill()


async def run_call(connection, call: dict):
    offered = time.monotonic()
    # His first words, from the moment his device says connected: Pipecat throws the track's sound away until its
    # pipeline reads it, a second or more later (the speech services connect first). Kept, it is read when they are up.
    ears = connection.audio_input_track()
    if ears is not None:
        ears._receiver._enabled = True
    stt, tts = providers(call)
    if call.get("hears") is False:
        stt = "none"
    # Local models: downloaded and loaded once per process (a first call waits for them; later calls start at once).
    if stt == "whisper" or tts == "kokoro":
        await asyncio.to_thread(local_voice.ensure, stt == "whisper", tts == "kokoro")
    transport = SmallWebRTCTransport(
        webrtc_connection=connection,
        params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
    )
    context = LLMContext()
    user_params = await EARS.take()
    pair = LLMContextAggregatorPair(context, user_params=user_params)
    stats = CallStats((call.get("elKey"), call.get("token")))
    rec = stats.tape = tape.start(call["id"]) if call.get("keep") is not False else None
    quiet = Quiet()
    speech_cut = SpeechCut()
    after_stt = AfterStt(quiet, stats, call["id"])
    send_cue = cue_sender(call) if BRAIN == "pi" else None
    cues = CueTrack(send_cue, gaps=call.get("hears") is not False)
    clock = HoldClock()
    hold = quiet.hold = Hold(transport, clock, quiet, cues, call["id"])
    stats.track = hold._track
    for strat in user_params.user_turn_strategies.start or []:
        if isinstance(strat, FreshWordsStartStrategy):
            strat.hold = hold
    pipeline = Pipeline(
        [
            transport.input(),
            StageCount(stats, {InputAudioRawFrame: "audio_in"}),
            Deaf() if stt == "none" else make_stt(call),
            StageCount(stats, {TranscriptionFrame: "finals", InterimTranscriptionFrame: "partials"}),
            after_stt,
            pair.user(),
            quiet,
            StageCount(stats, {LLMContextFrame: "requests"}),
            make_brain(call),
            StageCount(stats, {LLMTextFrame: "text"}),
            ReplyEnd(quiet),
            ReplyHold(quiet),
            StageCount(stats, {LLMFullResponseEndFrame: "replies", TTSSpeakFrame: "speak"}),
            speech_cut,
            cues.pre,
            make_tts(call),
            StageCount(stats, {TTSAudioRawFrame: "tts_audio"}),
            transport.output(),
            cues.post,
            hold,
            StageCount(stats, {BotStartedSpeakingFrame: "bot_spoke"}, call["id"]),
            pair.assistant(),
        ]
    )
    latency = UserBotLatencyObserver()

    @latency.event_handler("on_latency_breakdown")
    async def _breakdown(_obs, b):
        parts = [{"what": getattr(c, "label", None) or getattr(c, "name", None) or str(c), "secs": getattr(c, "duration_secs", None)} for c in (b.contributions or [])]
        jlog(ev="turn", call=call["id"], brain=BRAIN, total=b.total_secs, user_turn=b.user_turn_secs, ttfb=[{"p": t.processor, "s": t.duration_secs} for t in (b.ttfb or [])], parts=parts, user_stopped_at=b.user_turn_start_time)
        for line in b.turn_contribution_lines():
            logger.info(line)

    task = PipelineTask(
        pipeline,
        params=PipelineParams(enable_metrics=True, enable_usage_metrics=True),
        observers=[latency],
        clock=clock,
        idle_timeout_secs=None,  # silence is Carl working, never a reason to end
    )

    @task.event_handler("on_pipeline_error")
    async def _error(_task, frame):
        # A provider's error (an STT refusing the key, a TTS out of quota) used to go only to the discarded stderr.
        stats.error(getattr(getattr(frame, "processor", None), "name", None) or "pipeline", getattr(frame, "error", frame))
        # Gone for good (no credits left): the box is told now, not found out by a silence.
        if not getattr(getattr(frame, "processor", None), "is_usable", True):
            await end_on_box(call, lost=True)

    side = asyncio.create_task(speak_channel(call, task, quiet, speech_cut.cut, hold)) if BRAIN == "pi" else None
    after_stt.start(task)
    # The device offered this call again (its connection dropped and it reconnected): this pipeline replaces the old
    # one, which ends without ending the call on the box.
    old = RUNS.get(call["id"])
    RUNS[call["id"]] = task
    if old is not None:
        jlog(ev="call.reconnect", call=call["id"])
        await old.cancel()

    @transport.event_handler("on_client_disconnected")
    async def _gone(_t, _c):
        await task.cancel()

    jlog(ev="call.start", call=call["id"], brain=BRAIN, stt=stt, tts=tts, setupMs=round((time.monotonic() - offered) * 1000))
    try:
        await PipelineRunner(handle_sigint=False).run(task)
    finally:
        if side:
            side.cancel()
        if after_stt.loop:
            after_stt.loop.cancel()
        if hold.loop:
            hold.loop.cancel()
        if send_cue is not None:
            await send_cue.close()
        replaced = RUNS.get(call["id"]) is not task
        if not replaced:
            RUNS.pop(call["id"], None)
        jlog(ev="call.end", call=call["id"], replaced=replaced, stages=stats.summary())
        if rec is not None:
            rec.close()
        EARS.refill_soon()  # a second press right after this call finds its models loaded
        # The device is gone: the call ends on the box too (its turns go back to the conversation's own model) —
        # unless a reconnect took it over.
        if not replaced:
            await end_on_box(call)


# ---------------------------------------------------------------- signalling (loopback)

handler = SmallWebRTCRequestHandler()
# Tests only (VC_VOICE_TEST=1): transcripts dropped until then (AfterStt).
TEST_DROP = {"until": 0.0}


async def test_drop(request: web.Request) -> web.Response:
    if request.remote not in ("127.0.0.1", "::1"):
        return web.json_response({"error": "loopback only"}, status=403)
    b = await request.json()
    TEST_DROP["until"] = time.monotonic() + float(b.get("secs", 8))
    return web.json_response({"ok": True})


# The pipeline running each call (a reconnect's offer replaces it).
RUNS: dict[str, PipelineTask] = {}


async def offer(request: web.Request) -> web.Response:
    if request.remote not in ("127.0.0.1", "::1"):
        return web.json_response({"error": "loopback only"}, status=403)
    b = await request.json()
    call = b.get("call") or {}
    if BRAIN == "pi" and not (call.get("id") and call.get("token") and call.get("base")):
        return web.json_response({"error": "call id, token and base required"}, status=400)
    if not call.get("elKey") and "elevenlabs" in providers(call):
        return web.json_response({"error": "no ElevenLabs key"}, status=400)
    if "whisper" in providers(call) or "kokoro" in providers(call):
        missing = local_voice.missing_packages()
        if missing:
            return web.json_response({"error": f"local voice not installed ({missing})"}, status=503)
    call.setdefault("id", f"echo-{int(time.time() * 1000)}")

    SECRETS.update(s for s in (call.get("elKey"), call.get("token")) if isinstance(s, str) and len(s) >= 8)

    async def go(connection):
        try:
            await run_call(connection, call)
        except Exception as e:
            # A call that broke here ended with no line anywhere (an unawaited task's exception).
            jlog(ev="call.error", call=call["id"], error=redact(f"{type(e).__name__}: {e}")[:300])
            logger.error(f"call {call['id']}: {type(e).__name__}: {e}")

    async def started(connection):
        asyncio.create_task(go(connection))

    answer = await handler.handle_web_request(
        SmallWebRTCRequest(sdp=b["sdp"], type=b["type"], pc_id=b.get("pc_id")),
        started,
    )
    return web.json_response(answer)


async def say(request: web.Request) -> web.Response:
    """One line in the local voice (Kokoro, VC_KOKORO_VOICE), as base64 WAV: the first-run tutorial's narration.
    Only when the model is already loaded: 503 at once otherwise (never a download or a load on this path)."""
    if request.remote not in ("127.0.0.1", "::1"):
        return web.json_response({"error": "loopback only"}, status=403)
    b = await request.json()
    text = " ".join(str(b.get("text") or "").split())[:400]
    if not text:
        return web.json_response({"error": "text required"}, status=400)
    k = local_voice._kokoro
    if k is None:
        return web.json_response({"error": f"the local voice is {local_voice._state.get('kokoro', 'absent')}"}, status=503)
    import base64
    import io
    import wave

    import numpy as np

    samples, rate = await asyncio.to_thread(k.create, text, voice=local_voice.KOKORO_VOICE, speed=1.0, lang="en-us")
    pcm = (np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0) * 32767).astype("<i2").tobytes()
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate))
        w.writeframes(pcm)
    return web.json_response({"wav": base64.b64encode(buf.getvalue()).decode("ascii")})


def end_with_server() -> None:
    """In a scope of its own, systemd no longer ends this process with the server's: a server that dies takes it along
    (else it would hold the port against the next one)."""
    try:
        import ctypes
        import signal

        ctypes.CDLL(None).prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG: its calls ended with the server
    except Exception as e:
        logger.warning(f"pdeathsig: {e}")


def main():
    log_problems()
    end_with_server()
    _patch_audio_track()
    preload()
    app = web.Application()

    async def keep_ears(_app):
        task = asyncio.create_task(EARS.keep())
        yield
        task.cancel()

    app.cleanup_ctx.append(keep_ears)
    app.router.add_post("/offer", offer)
    app.router.add_post("/say", say)
    if os.environ.get("VC_VOICE_TEST") == "1":
        app.router.add_post("/test/drop-transcripts", test_drop)
    app.router.add_get("/health", lambda _r: web.json_response({"ok": True, "brain": BRAIN, "stt": STT, "tts": TTS, "local": local_voice.status()}))
    if os.environ.get("VC_VOICE_LOCAL_PREFETCH") == "1":
        # This install speaks locally: fetch and load the models now, not on the first call.
        import threading

        threading.Thread(target=local_voice.prefetch, daemon=True).start()
    # Told to stop, it gives the port up in seconds (aiohttp waits a minute for open requests otherwise): the next server's
    # pipeline finds it free.
    web.run_app(app, sock=LISTENER, shutdown_timeout=2.0, print=lambda _s: print("[voice ready]", flush=True))


if __name__ == "__main__":
    main()
