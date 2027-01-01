"""The speak gate (bot.py Gate): a finished job's result never starts while Carl is talking, while his turn is still being
endpointed, or while the voice is mid-reply to him; it waits for the next real gap, however long he goes on.

  python test_gate.py      (the pipeline's own environment: pipecat installed)
"""

from __future__ import annotations

import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from pipecat.frames.frames import (  # noqa: E402
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)

from bot import AudioClock, CallStats, CueTrack, HeardUntil, HoldClock, HoldRule, FreshWordsStartStrategy, Gate, QuietWords, ResultFlow, SttWatch, clean_noise, drop_queued, listener_sound, split_pause, spoken_words, turn_settled  # noqa: E402

Q = Gate.QUIET_SECS


def fresh() -> Gate:
    return Gate(0.0)


def test_words_the_vad_never_marked_are_his_line_once_they_stay_the_same():
    q = QuietWords()
    q.on_partial("Hello?", 1.0)
    assert not q.due(1.5)
    q.on_partial("Hello? No.", 1.6)  # still coming
    q.on_partial("hello, no", 2.0)  # the STT repeats itself: not news
    assert not q.due(2.2)
    assert q.due(2.31)
    assert not q.due(5.0)  # once
    # His voice is marked: the VAD's own stop ends the line.
    q.on_partial("What", 6.0)
    q.on_voice(True)
    q.on_partial("What is", 6.2)
    assert not q.due(9.0)
    q.on_voice(False)
    assert not q.due(12.0)
    # Committed meanwhile.
    q.on_partial("Okay", 13.0)
    q.on_final()
    assert not q.due(15.0)


def test_a_call_that_does_not_listen_waits_while_his_device_hears_him_talk():
    g = fresh()
    g.talking_until = 5.0
    assert not g.idle(4.9)
    assert g.idle(5.1)  # his device stopped saying so (or was lost): it never waits for good


def test_idle_when_nobody_talks():
    g = fresh()
    assert not g.idle(Q - 0.1)
    assert g.idle(Q)


def test_waits_while_he_is_talking():
    # The bar completes (a result arrives) at t=5 while he talks; nothing starts until his exchange is over.
    g = fresh()
    g.on_frame(VADUserStartedSpeakingFrame(), 3.0)
    assert not g.idle(3.4)  # his voice, before a word is transcribed
    g.on_frame(UserStartedSpeakingFrame(), 3.5)
    for t in (5.0, 6.0, 8.0):
        assert not g.idle(t)
    g.on_frame(VADUserStoppedSpeakingFrame(), 8.2)
    # Endpointing: his voice stopped, the turn model hasn't ended his turn yet.
    assert not g.idle(8.2 + Q + 1)
    g.on_frame(UserStoppedSpeakingFrame(), 9.0)
    # His turn ended: its reply is owed, so still no.
    assert not g.idle(9.0 + Q + 1)
    g.reply_done(11.0)
    g.on_frame(BotStartedSpeakingFrame(), 11.2)
    assert not g.idle(14.0)  # the voice answering him
    g.on_frame(BotStoppedSpeakingFrame(), 15.0)
    assert not g.idle(15.0 + Q - 0.1)
    assert g.idle(15.0 + Q + 0.01)  # the next real gap


def test_endpointing_holds_even_after_his_voice_stops():
    g = fresh()
    g.on_frame(UserStartedSpeakingFrame(), 1.0)
    g.on_frame(VADUserStoppedSpeakingFrame(), 2.0)
    assert not g.idle(10.0)  # the turn is still open (Smart Turn waiting): no result speaks into his pause


def test_waits_while_the_voice_is_mid_reply():
    g = fresh()
    g.on_frame(UserStartedSpeakingFrame(), 1.0)
    g.on_frame(UserStoppedSpeakingFrame(), 2.0)
    g.reply_done(3.0)
    g.on_frame(BotStartedSpeakingFrame(), 3.1)
    assert not g.idle(3.1 + Q + 5)
    g.on_frame(BotStoppedSpeakingFrame(), 10.0)
    assert g.idle(10.0 + Q + 0.01)


def test_reply_owed_holds_between_his_turn_and_the_reply():
    # His turn ended; the reply's text hasn't come (the model is thinking): a result must not jump in front.
    g = fresh()
    g.on_frame(UserStartedSpeakingFrame(), 1.0)
    g.on_frame(UserStoppedSpeakingFrame(), 2.0)
    assert not g.idle(2.0 + Q + 3)
    g.reply_done(6.0)
    assert g.idle(6.0 + Q + 0.01)


def test_he_keeps_talking_for_minutes():
    g = fresh()
    g.on_frame(VADUserStartedSpeakingFrame(), 1.0)
    g.on_frame(UserStartedSpeakingFrame(), 1.3)
    t = 1.3
    while t < 300:  # five minutes of him talking, pauses and all
        g.on_frame(VADUserStoppedSpeakingFrame(), t + 4)
        assert not g.idle(t + 4.5)
        g.on_frame(VADUserStartedSpeakingFrame(), t + 5)
        assert not g.idle(t + 5.5)
        t += 5
    g.on_frame(VADUserStoppedSpeakingFrame(), t)
    g.on_frame(UserStoppedSpeakingFrame(), t + 0.5)
    g.reply_done(t + 2)
    g.on_frame(BotStartedSpeakingFrame(), t + 2.2)
    g.on_frame(BotStoppedSpeakingFrame(), t + 6)
    assert g.idle(t + 6 + Q + 0.01)


def test_a_reply_that_never_comes_stops_holding():
    # An exchange whose reply was cancelled with no words never blocks results forever.
    g = fresh()
    g.on_frame(UserStartedSpeakingFrame(), 1.0)
    g.on_frame(UserStoppedSpeakingFrame(), 2.0)
    assert not g.idle(2.0 + Gate.OWED_MAX_SECS - 1)
    assert g.idle(2.0 + Gate.OWED_MAX_SECS + 0.1)


def test_a_result_is_said_whole_gated_once():
    # One result in four sentences: the gap is waited for once, then the rest goes straight on (no 1.2 s per piece).
    f = ResultFlow()
    assert f.next(7, 0) == "gate"
    f.started(7, 0)
    assert [f.next(7, 0) for _ in range(3)] == ["go", "go", "go"]
    # The next result waits for its own gap.
    assert f.next(8, 0) == "gate"


def test_talking_over_a_result_stops_the_rest():
    f = ResultFlow()
    f.started(3, 2)
    assert f.next(3, 3) == "drop"  # he started a turn while it played: a barge-in
    assert f.next(3, 3) == "drop"
    assert f.next(4, 3) == "gate"  # a later result is said (after its gap)


def test_an_interrupted_result_is_never_replayed():
    f = ResultFlow()
    f.started(5, 0)
    assert f.next(5, 1) == "drop"
    assert f.next(5, 2) == "drop"
    assert f.next(6, 2) == "gate"


def test_a_line_that_never_came_back_as_words_is_said_so_once():
    # Scribe dropped a whole line: 2.9 s of his voice, no partial, no final (the roleplay's "Dude, don't spoil it.").
    w = SttWatch()
    w.voice_start(10.0)
    w.voice_stop(12.9)
    assert not w.due(13.0, bot_speaking=False)
    assert w.due(12.9 + SttWatch.WAIT_SECS, bot_speaking=False)
    assert not w.due(20.0, bot_speaking=False)  # once


def test_words_arriving_late_or_a_short_sound_are_not_a_miss():
    w = SttWatch()
    w.voice_start(0.0)
    w.voice_stop(2.0)
    w.words()  # the final came 0.4 s after his voice stopped
    assert not w.due(10.0, bot_speaking=False)
    w.voice_start(20.0)
    w.voice_stop(20.4)  # a cough, a click: too short to be a line
    assert not w.due(30.0, bot_speaking=False)
    w.voice_start(40.0)
    w.voice_stop(42.0)
    assert not w.due(44.6, bot_speaking=True)  # never over the voice
    assert w.due(45.0, bot_speaking=False)


def test_scribes_noise_marks_come_out_of_his_words():
    assert clean_noise("Okay, so the reason you only need B minus one passes is that a shortest path- Mm-hmm ... if there's no negative cycle,") == "Okay, so the reason you only need B minus one passes is that a shortest path- if there's no negative cycle,"
    assert clean_noise("Mm-hmm ... I'm gonna think about question two.") == "I'm gonna think about question two."
    assert clean_noise("Mm-hmm ...") == ""
    assert clean_noise("Mm-hmm.") == "Mm-hmm."  # him saying it: kept
    assert clean_noise("Hmm. Okay, so B is three.") == "Hmm. Okay, so B is three."


def test_a_reply_waits_until_his_turn_is_really_over():
    S = 0.8
    assert not turn_settled(True, 0.0, 10.0, S)  # he is talking
    assert not turn_settled(False, 10.0, 10.5, S)  # a pause between his sentences (0.5 s)
    assert turn_settled(False, 10.0, 10.8, S)  # quiet long enough: he has stopped
    # The Gate keeps when his voice stopped.
    g = fresh()
    g.on_frame(VADUserStartedSpeakingFrame(), 1.0)
    g.on_frame(VADUserStoppedSpeakingFrame(), 3.0)
    assert g.voice_off_at == 3.0 and not g.voice


def test_an_untagged_piece_is_gated_like_before():
    f = ResultFlow()
    f.started(None, 0)
    assert f.next(None, 0) == "gate"


def test_gate_counts_his_turns():
    g = fresh()
    g.on_frame(UserStartedSpeakingFrame(), 1.0)
    g.on_frame(UserStoppedSpeakingFrame(), 2.0)
    g.on_frame(UserStartedSpeakingFrame(), 3.0)
    assert g.user_turns == 2


def test_a_silent_call_says_where_it_stopped():
    # 2026-11-19: connected, his mic moving, no reply, and no log said which stage died.
    s = CallStats()
    assert s.silent_at() == "audio_in"
    s.add("audio_in", 500)
    assert s.silent_at() == "vad"
    s.add("vad")
    assert s.silent_at() == "stt"
    s.add("partials", 3)
    assert s.silent_at() == "turn"
    s.add("requests")
    assert s.silent_at() == "tts"
    s.add("bot_spoke")
    assert s.silent_at() is None and s.summary()["silent_at"] is None


def test_a_replys_stages_are_timed_from_his_last_sound_once_per_request():
    s = CallStats()
    assert s.reply_stages() is None
    s.voice_end(time.monotonic() - 1.0)
    for stage in ("finals", "requests", "text", "tts_audio"):
        s.add(stage)
    ms = s.reply_stages()
    assert list(ms) == ["final", "request", "text", "tts_audio", "spoke"]
    assert all(1000 <= v < 1500 for v in ms.values())
    assert s.reply_stages() is None  # the same reply going on after a pause


def test_a_finished_line_waiting_behind_its_first_partial_is_answered():
    # 2026-12-25, on a busy box: the partial started his turn, whose interruption emptied the queue the final was
    # waiting in; the turn ended with no words.
    import asyncio

    import bot
    from pipecat.frames.frames import InterimTranscriptionFrame, LLMContextFrame, TranscriptionFrame
    from pipecat.processors.aggregators.llm_context import LLMContext
    from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
    from pipecat.processors.frame_processor import FrameProcessor

    asked = []

    class Brain(FrameProcessor):
        async def process_frame(self, frame, direction):
            await super().process_frame(frame, direction)
            if isinstance(frame, LLMContextFrame):
                asked.append(frame.context.messages[-1]["content"])
            await self.push_frame(frame, direction)

    async def run():
        pair = LLMContextAggregatorPair(LLMContext(), user_params=bot.Ears.make())
        task = bot.PipelineTask(bot.Pipeline([pair.user(), Brain()]), idle_timeout_secs=None)

        async def feed():
            await asyncio.sleep(0.5)
            line = TranscriptionFrame("Hello? No.", "u", "t")
            line.finalized = True
            bot.keep_words(line)
            await task.queue_frames([InterimTranscriptionFrame("Hello?", "u", "t"), line])
            for _ in range(80):
                await asyncio.sleep(0.1)
                if asked:
                    break
            await task.cancel()

        feeding = asyncio.create_task(feed())
        try:
            await bot.PipelineRunner(handle_sigint=False).run(task)
        except asyncio.CancelledError:
            pass
        await feeding

    asyncio.run(run())
    assert asked == ["Hello? No."]


def test_a_providers_error_is_kept_without_the_calls_secrets():
    s = CallStats(("sk_live_secret_key", "callToken123", None))
    s.error("ElevenLabsTTSService#0", "1008 Invalid API key sk_live_secret_key for callToken123")
    s.error("ElevenLabsTTSService#0", "1008 Invalid API key sk_live_secret_key for callToken123")
    for i in range(10):
        s.error("stt", f"error {i}")
    errors = s.summary()["errors"]
    assert errors[0] == {"where": "ElevenLabsTTSService#0", "error": "1008 Invalid API key *** for ***"}
    assert len(errors) == CallStats.MAX_ERRORS
    assert "secret" not in repr(errors) and "Token" not in repr(errors)


def test_a_page_cue_fires_with_the_word_that_introduces_it():
    t = CueTrack()
    # The box's pieces as the TTS gets them: a cue before the first sentence, one between, one at the end.
    assert t.strip(" \u27E6c1\u27E7") == " "
    assert t.strip(" Adam keeps two running averages.") == " Adam keeps two running averages."
    assert t.strip(" \u27E6c2\u27E7 The first, m, is the momentum. \u27E6c3\u27E7") == "  The first, m, is the momentum. "
    assert t.pending == [(0, 1), (5, 2), (11, 3)]
    # Word frames come out of the transport as each word starts: a cue comes with the word before it.
    assert t.played("Adam") == [1]
    assert [t.played(w) for w in ["keeps", "two", "running"]] == [[], [], []]
    assert t.played("averages.") == [2]
    assert t.played("The") == []
    assert t.played("—") == []  # no letter, no word (as the box counts)
    for w in ["first,", "m,", "is", "the"]:
        t.played(w)
    assert t.played("momentum.") == [3]
    assert t.finished() == []


def test_an_interruption_drops_the_cues_not_reached_and_says_what_was_heard():
    t = CueTrack()
    t.strip("One two three \u27E6c7\u27E7 four five.")
    for w in ["One", "two"]:
        t.played(w)
    assert t.cut() == {"words": 2, "sent": 2, "pending": 1}
    assert t.pending == [] and t.words_out == 0
    assert spoken_words("x = 2 , so — yes") == ["x", "2", "so", "yes"]


def test_a_backchannel_in_a_pause_inside_the_reply_is_still_listening():
    import time as _t
    s = FreshWordsStartStrategy(min_words=1, use_interim=True)
    s._bot_speaking = False
    assert not s.listening()
    s._bot_quiet_at = _t.monotonic()  # the voice paused between two sentences just now
    assert s.listening()
    s._bot_quiet_at = _t.monotonic() - FreshWordsStartStrategy.REPLY_GAP_SECS - 0.1
    assert not s.listening()


def test_over_the_reply_one_stray_word_is_listening_a_question_or_two_words_take_the_turn():
    assert listener_sound("Mm-hmm.", True) == "listening"
    assert listener_sound("Adam.", True) == "listening"  # a "mm-hmm" the STT heard as a word
    assert listener_sound("Adam", False) == "wait"
    assert listener_sound("Why?", True) is None
    assert listener_sound("Stop.", True) is None
    assert listener_sound("What's this?", True) is None
    assert listener_sound("why line seven", False) is None
    assert listener_sound("", True) is None


def test_a_pause_after_every_two_sentences_and_it_is_never_a_word():
    t = CueTrack()
    assert t.paced("One sentence with a few more words in it to count.") == "One sentence with a few more words in it to count."
    out = t.paced(" Two sentences here, and this one is long enough too.")
    assert out.endswith('<break time="1.1s" /> ')
    assert t.paced("Three.") == "Three."
    assert spoken_words(out)[-1] == "too."
    assert t.paced("Short. Short.") == "Short. Short."
    # Read aloud, he cuts in with a key: no gaps.
    line = "One sentence with a few more words in it to count. Two sentences here, and this one is long enough too."
    assert CueTrack(gaps=False).paced(line) == line


def test_heard_only_counts_the_words_that_started_before_his_duck():
    import time as _t
    t = CueTrack()
    t.strip("One two three four.")
    for w in ["One", "two"]:
        t.played(w)
    t.times = [100.0, 100.3]  # when each started playing here
    t.played("three")
    t.times[-1] = 100.6
    t.hold_at(100.45)  # his device ducked then (its playout delay taken off)
    assert t.cut() == {"words": 2, "sent": 3, "pending": 0}
    # No duck (a typed stop): the words of the last playout delay were not heard yet.
    t.played("four")
    t.playout = 5.0
    assert t.cut()["words"] == 0 and _t.time() > 0


def test_a_hold_goes_on_unconfirmed_after_his_sound_ends_and_never_past_the_cap():
    r = HoldRule()
    assert r.start(10.0) and not r.start(10.1)
    # A cough: his voice on, then off at 10.3; nothing for CONFIRM_SECS after: on from where it held.
    assert r.due(10.2, True, -1e9) is None
    assert r.due(10.5, False, 10.3) is None
    assert r.due(10.3 + HoldRule.CONFIRM_SECS, False, 10.3) == "unconfirmed"
    # A sound the box's VAD never heard (a keyboard): CONFIRM_SECS from the hold.
    r = HoldRule(); r.start(0.0)
    assert r.due(0.39, False, -1e9) is None and r.due(0.4, False, -1e9) == "unconfirmed"
    # One word still being heard waits for the next; he talks on without words: the cap.
    r = HoldRule(); r.start(0.0); r.word_pending = True
    assert r.due(1.0, False, 0.2) is None
    assert r.due(HoldRule.MAX_SECS, False, 0.2) == "max"
    # Still his voice at that point: never on over it, up to its own cap.
    assert r.due(HoldRule.MAX_SECS, True, -1e9) is None
    assert r.due(HoldRule.VOICE_MAX_SECS, True, -1e9) == "max"


def test_a_listening_word_goes_on_only_once_he_is_quiet():
    # "Oh wait, so ...": "Oh" comes first and he is still talking (the reply spoke over the rest of his line).
    r = HoldRule(); r.start(0.0); r.listener = True
    assert r.due(0.35, True, -1e9) is None and r.due(2.0, True, -1e9) is None
    # "Mm-hmm.": his voice off at 0.8, on a moment after.
    assert r.due(0.9, False, 0.8) is None
    assert r.due(0.81 + HoldRule.LISTENER_SECS, False, 0.8) == "backchannel"
    r.end("backchannel", 1.0)
    # He goes on after that pause: it holds again; not after a real cut, and not much later.
    assert r.again(1.5) and not r.again(1.0 + HoldRule.AGAIN_SECS)
    r.start(1.5)
    assert not r.listener
    r.end("confirmed", 2.0)
    assert not r.again(2.1)


def test_a_cut_drops_what_the_held_track_still_has():
    from collections import deque

    class Fut:
        ok = False
        def done(self): return self.ok
        def set_result(self, v): self.ok = v

    class Track:
        pass

    t, f = Track(), Fut()
    t._chunk_queue = deque([(b"a", None), (b"b", f)])
    drop_queued(t)
    assert not t._chunk_queue and f.ok
    drop_queued(Track())


def test_a_box_that_listens_late_does_not_take_unheard_sound_for_quiet():
    h = HeardUntil()
    for i in range(50):
        h.audio(0.02, 10.0 + 0.02 * (i + 1))
    assert abs(h.at(11.0) - 11.0) < 1e-6
    # The box stalls 1 s: held at 11.0, and at 11.9 it has listened to nothing since.
    r = HoldRule(); r.start(11.0)
    assert r.due(11.9, False, -1e9, h.at(11.9)) is None
    # It catches up: 0.4 s of his sound listened to with no voice in it.
    for i in range(20):
        h.audio(0.02, 12.0)
    assert r.due(12.0, False, -1e9, h.at(12.0) + 1e-6) == "unconfirmed"
    # Audio lost on the way is not waited for forever.
    for i in range(600):
        h.audio(0.02, 20.0 + 0.02 * (i + 1))
    assert abs(h.at(32.0) - 32.0) < 0.05


def test_the_clock_stops_while_the_reply_is_held():
    c = HoldClock()
    raw = [1_000]
    c._raw = lambda: raw[0]
    assert c.get_time() == 1_000
    c.hold(); raw[0] = 5_000
    assert c.get_time() == 1_000
    c.release(); raw[0] = 6_000
    assert c.get_time() == 2_000


def test_the_stt_spellings_of_a_hum_or_a_nod_are_listening_not_a_turn():
    for heard in ["MM hump.", "Mmm, hum.", "Mmm hmm.", "Uh-huh.", "Mhmm.", "Yeah, fine.", "Okay, good.", "Hmm.", "Mm-hmm.", "Yep."]:
        assert listener_sound(heard, True) == "listening", heard
    for turn in ["Wait.", "Why?", "Hum what?", "Stop, give me an example.", "Mm, why the square root?", "Okay so why that"]:
        assert listener_sound(turn, True) != "listening", turn


def test_captions_are_told_only_once_his_device_plays_the_word_and_a_cut_drops_a_late_one():
    import asyncio

    sent: list[dict] = []

    async def send(body: dict) -> None:
        sent.append(body)

    async def run() -> None:
        t = CueTrack(send)
        t.playout = 0.05  # his device plays a word 50 ms after it starts here
        t.strip("One two three four.")
        t.played("One")
        t._fire_heard(t.said_now())
        await asyncio.sleep(0.01)
        assert sent == []  # not yet: he has not heard "One"
        await asyncio.sleep(0.06)
        assert [b["said"] for b in sent] == [1]
        assert t.said_now() is None  # no new word, nothing to tell
        for w in ["two", "three"]:
            t.played(w)
        t._fire_heard(t.said_now())  # "three" starts here...
        t.cut()  # ...and he cuts in before his device plays it: that caption never goes
        await asyncio.sleep(0.08)
        assert [b["said"] for b in sent] == [1]
        # After the cut the count starts again from nothing.
        t.played("Next")
        assert t.said_now()["said"] == 1

    asyncio.run(run())


def test_word_times_sit_on_the_audio_clock_not_the_sum_of_alignment_ends():
    # Two chunks of 24 kHz s16 audio, 1.0 s and 0.5 s: the second chunk's words start 1.0 s in, whatever its alignment's
    # last character said (the trailing silence counts).
    c = AudioClock()
    assert c.chunk(48000, 24000) == 0.0
    assert c.chunk(24000, 24000) == 1.0
    assert c.chunk(100, 24000) == 1.5
    c.reset()
    assert c.chunk(10, 24000) == 0.0


def test_a_pause_tag_becomes_silence_after_its_piece_and_is_never_sent_to_be_said():
    # v4 takes no SSML: the piece goes without its tag, and the pause is its own silence.
    assert split_pause('It stops there. <break time="1.1s" /> ') == ("It stops there.  ", 1.1)
    assert split_pause("Then it goes on. ") == ("Then it goes on. ", 0)


if __name__ == "__main__":
    n = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
            print(f"ok  {name}")
    print(f"{n} passed")
