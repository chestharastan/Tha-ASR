"""Streaming voice-activity detection for the live microphone mode: cuts a continuous stream into utterances."""
import collections

import numpy as np
from faster_whisper.vad import get_vad_model

SR = 16000
FRAME = 512  # Silero VAD frame: 32 ms at 16 kHz


class StreamVAD:
    """Silero VAD (the ONNX file bundled with faster-whisper) fed frame by frame, LSTM state kept between calls."""

    def __init__(self):
        self.session = get_vad_model().session
        self.h = np.zeros((1, 1, 128), np.float32)
        self.c = np.zeros((1, 1, 128), np.float32)
        self.tail = np.zeros(64, np.float32)

    def reset(self):
        self.h[:] = 0
        self.c[:] = 0

    def probs(self, blocks):  # blocks: (n, 512) float32
        ctx = np.concatenate([self.tail[None, :], blocks[:-1, -64:]], 0)
        x = np.concatenate([ctx, blocks], 1).astype(np.float32)
        out, self.h, self.c = self.session.run(None, {"input": x, "h": self.h, "c": self.c})
        self.tail = blocks[-1, -64:].copy()
        return out.reshape(-1)


class Segmenter:
    """Cuts a continuous stream into utterances: starts on speech, ends after `pause` s of silence.

    Between utterances nothing is buffered or decoded, so it can listen for hours. A very long utterance is
    cut at `max_utt` s (the decoder cannot emit more than ~448 tokens per window).

    The VAD's recurrent state is cleared every `reset_every` s, but only while idle: left running for a long
    time it drifts and starts missing speech (seen when it ran over a 25 min recording)."""

    def __init__(self, pause=0.8, max_utt=15.0, partial_every=1.5, reset_every=10.0):
        self.vad = StreamVAD()
        self.reset_frames = int(reset_every * SR / FRAME) if reset_every else 0
        self.since_reset = 0
        self.pause = max(1, int(pause * SR / FRAME))
        self.max_frames = int(max_utt * SR / FRAME)
        self.partial = int(partial_every * SR / FRAME)
        self.buf = np.zeros(0, np.float32)
        self.preroll = collections.deque(maxlen=10)  # 320 ms kept so the first syllable is not clipped
        self.frames, self.pr, self.speaking, self.run, self.sil = [], [], False, 0, 0
        self.t = 0  # frames seen
        self.uid, self.start_t, self.last_partial = 0, 0.0, 0

    def _final(self, frames, events):
        audio = np.concatenate(frames)
        if len(audio) >= 0.3 * SR:
            events.append(("final", self.uid, audio, self.start_t, self.start_t + len(audio) / SR))
            self.uid += 1

    def feed(self, pcm, flush=False):
        events = []
        self.buf = np.concatenate([self.buf, pcm])
        n = len(self.buf) // FRAME
        if n:
            blocks = self.buf[:n * FRAME].reshape(n, FRAME)
            self.buf = self.buf[n * FRAME:]
            if self.reset_frames and not self.speaking and self.since_reset >= self.reset_frames:
                self.vad.reset()
                self.since_reset = 0
            self.since_reset += n
            for frame, p in zip(blocks, self.vad.probs(blocks)):
                self.t += 1
                if not self.speaking:
                    self.preroll.append(frame)
                    self.run = self.run + 1 if p >= 0.5 else 0
                    if self.run >= 3:  # ~100 ms of speech
                        self.speaking, self.sil = True, 0
                        self.frames = list(self.preroll)
                        self.pr = [1.0] * len(self.frames)  # speech probability of each kept frame
                        self.start_t = (self.t - len(self.frames)) * FRAME / SR
                        self.last_partial = 0
                        events.append(("state", "speaking"))
                    continue
                self.frames.append(frame)
                self.pr.append(p)
                self.sil = self.sil + 1 if p < 0.35 else 0
                if self.sil >= self.pause:
                    self._final(self.frames[:max(1, len(self.frames) - self.sil + 6)], events)  # keep 200 ms of tail
                    self.speaking, self.frames, self.pr, self.run = False, [], [], 0
                    self.preroll.clear()
                    events.append(("state", "idle"))
                elif len(self.frames) >= self.max_frames:
                    # no pause for max_utt s: cut at the quietest moment of the last 2 s, not in the middle of a word
                    tail = int(2 * SR / FRAME)
                    cut = len(self.frames) - tail + int(np.argmin(self.pr[-tail:])) + 1
                    self._final(self.frames[:cut], events)
                    self.start_t += cut * FRAME / SR
                    self.frames, self.pr = self.frames[cut:], self.pr[cut:]
                    self.sil, self.last_partial = 0, 0
                elif len(self.frames) - self.last_partial >= self.partial:
                    events.append(("partial", self.uid, np.concatenate(self.frames), self.start_t))
                    self.last_partial = len(self.frames)
        if flush and self.speaking and self.frames:
            self._final(self.frames, events)
            self.speaking, self.frames, self.pr = False, [], []
            events.append(("state", "idle"))
        return events

