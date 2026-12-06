import {isTransitionPlan} from '../track/dj-contract.mjs';
// Two independent rendering workers feed one AudioContext. Incoming PCM must cover
// the overlap before we automate either fader. The browser's audio clock runs the
// envelopes and the guard loop even when the tab isn't drawing animation frames.
const safety = .075;
const seam = .012;
const ramp = (param, from, to, when, duration) => {
  param.cancelScheduledValues(when);
  param.setValueAtTime(from, when);
  param.linearRampToValueAtTime(to, when + duration);
};
const stop = source => { try { source?.stop(); } catch { /* already ended */ } };


const smooth = x => { const t = Math.max(0, Math.min(1, x)); return t * t * (3 - 2 * t); };
const echoLevel = (seconds, duration) => .30 * smooth(seconds / .06) * smooth((duration - seconds) / .10);

// Repeat the outgoing half-beat into the incoming downbeat. Taps are printed
// into a bounded buffer; no feedback network survives cancellation or handoff.
function echoBuffer(ctx, sample, phase, beat, duration, rate) {
  const tap = Math.max(1, Math.round(beat * rate / 2));
  const buffer = ctx.createBuffer(2, Math.max(1, Math.round(duration * rate)), rate);
  for (let ch = 0; ch < 2; ch++) {
    const pcm = sample.getChannelData(ch), wet = buffer.getChannelData(ch);
    const from = ((phase - tap) % pcm.length + pcm.length) % pcm.length;
    for (let i = 0; i < wet.length; i++) {
      const repeat = Math.floor(i / tap);
      wet[i] = pcm[(from + i % tap) % pcm.length] * (.58 ** repeat) * echoLevel(i / rate, duration);
    }
  }
  return buffer;
}

function fadePair(out, into, plan, when) {
  // Complementary gains reserve headroom for the wet taps even for identical decks.
  const rise = new Float32Array(129), fall = new Float32Array(129);
  const duration = plan.strategy === 'cut' ? Math.min(.09, plan.duration) : plan.duration;
  for (let i = 0; i < rise.length; i++) {
    const t = i / (rise.length - 1), seconds = duration * t;
    const mix = smooth(plan.strategy === 'echo' ? seconds / .09 : t);
    const dry = plan.strategy === 'echo' ? 1 - echoLevel(seconds, duration) : 1;
    rise[i] = mix * dry;
    fall[i] = (1 - mix) * dry;
  }
  out.fader.gain.setValueCurveAtTime(fall, when, duration);
  into.fader.gain.setValueCurveAtTime(rise, when, duration);
  if (plan.strategy === 'blend') {
    // Hand over the bass as the two arrangements overlap.
    into.low.gain.setValueAtTime(-10, when);
    ramp(out.low.gain, 0, -10, when, duration * .65);
    ramp(into.low.gain, -10, 0, when + duration * .30, duration * .70);
  }
}

export function createDJPlayback(options, createDeck, rate) {
  let ctx = options.context, master, volume = 1, job = null, disposed = false;
  const ensure = () => {
    ctx ??= new (globalThis.AudioContext ?? globalThis.webkitAudioContext)({latencyHint: 'playback'});
    if (!master) { master = ctx.createGain(); master.gain.value = volume; master.connect(options.destination ?? ctx.destination); }
    return ctx;
  };
  function voice(worker) {
    const v = {};
    v.audio = () => {
      ensure();
      if (!v.fader) {
        v.input = ctx.createGain(); v.low = ctx.createBiquadFilter(); v.fader = ctx.createGain();
        v.low.type = 'lowshelf'; v.low.frequency.value = 160;
        v.input.connect(v.low); v.low.connect(v.fader); v.fader.connect(master);
      }
      return {context: ctx, destination: v.input};
    };
    const fault = error => {
      if (job?.incoming === v) finish('failed', error.message || 'Incoming audio worker failed');
      else if (current === v) options.onError?.(error);
    };
    const workerFault = event => fault(new Error(event.message || 'Audio worker failed'));
    worker.addEventListener?.('error', workerFault);
    worker.addEventListener?.('messageerror', workerFault);
    v.deck = createDeck({worker, audio: v.audio, onBuffer: advance, onError: fault,
      onLevels: (...args) => { if (current === v) options.onLevels?.(...args); },
      onEnd: () => {
        if (current !== v) return;
        if (!job) options.onEnd?.();
        else if (!job.guard && job.phase === 'preparing') finish('failed', 'The outgoing score ended before it could provide a cue');
      },
    });
    v.dispose = () => {
      worker.removeEventListener?.('error', workerFault);
      worker.removeEventListener?.('messageerror', workerFault);
      v.deck.dispose();
      v.input?.disconnect(); v.low?.disconnect(); v.fader?.disconnect();
    };
    return v;
  }
  let current = voice(options.worker);

  function emit(j, phase, message) {
    j.phase = phase;
    j.state = {phase, plan: j.plan, text: j.text, ...(message ? {message} : {})};
    options.onTransition?.(j.state);
  }
  function marker(when, callback) {
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 1, rate);
    source.connect(master);
    source.onended = () => { source.disconnect(); callback(); };
    source.start(when);
    return source;
  }
  function clearGuard(j) {
    if (!j.guard) return;
    stop(j.guard.source);
    j.guard.source.disconnect();
    j.guard.gain.disconnect();
    j.guard = null;
  }
  function reset(param, value) {
    param.cancelScheduledValues(0);
    param.setValueAtTime(value, ctx.currentTime);
  }
  // Reserve a repeating phrase at the audible queue's edge. As more outgoing
  // PCM arrives we move this reservation forward. A stalled worker need not
  // deliver one more message for the audio thread to reach the reserved loop.
  function audible(buffer) {
    if (!buffer) return false;
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < data.length; i += 16) if (Math.abs(data[i]) > .0004) return true;
    }
    return false;
  }
  function protect(j) {
    const deck = current.deck, now = ctx.currentTime;
    const limit = Math.min(deck.bufferedTo, Math.max(j.plan.at + j.plan.duration, deck.time + safety * 2));
    const when = deck.contextTime(limit);
    if (when == null || when <= now) return;
    if (j.guard && (j.guard.when <= now + seam || when < j.guard.when + .20 ||
        (j.guard.when > now + 1 && limit < j.plan.at + j.plan.duration))) return;
    const beat = 60 / j.plan.outgoingBpm;
    const seconds = Math.min(12, Number.isFinite(j.plan.barSeconds) && j.plan.barSeconds >= .1 ? j.plan.barSeconds : 4 * beat);
    let prefix = deck.captureLoop(limit, seconds);
    // During a written rest or a fading tail keep the preceding audible phrase.
    if (!audible(prefix)) {
      prefix = j.guard?.source.buffer;
      for (let bars = 1; !prefix && bars <= 4 && limit >= bars * seconds; bars++) {
        const earlier = deck.captureLoop(limit - bars * seconds, seconds);
        if (audible(earlier)) prefix = earlier;
      }
    }
    if (!prefix) return;
    clearGuard(j);
    const source = ctx.createBufferSource(), gain = ctx.createGain();
    source.buffer = prefix; source.loop = true; source.connect(gain); gain.connect(current.low);
    const at = Math.max(now, when - seam);
    gain.gain.value = 0; ramp(gain.gain, 0, 1, at, Math.max(.001, when - at));
    reset(current.input.gain, 1);
    ramp(current.input.gain, 1, 0, at, Math.max(.001, when - at));
    const length = prefix.length / rate;
    // The wrap lands on the cue itself. The tiny overlap before it plays the end of the phrase.
    source.start(at, Math.max(0, length - (when - at)));
    j.guard = {source, gain, when: at, downbeat: when, end: limit, seconds: length};
  }
  function finish(status, message, replacing = false) {
    const j = job;
    if (!j) return;
    job = null;
    clearInterval(j.timer);
    for (const source of j.markers) stop(source);
    if (j.echo) { stop(j.echo); j.echo.disconnect(); }
    const old = current;
    if (status === 'complete') current = j.incoming;
    clearGuard(j);
    if (status === 'complete') old.dispose();
    else {
      j.incoming?.dispose();
      if (old.input) { reset(old.input.gain, 1); reset(old.low.gain, 0); reset(old.fader.gain, 1); }
    }
    j.resolve({status, plan: j.plan, ...(message ? {message} : {})});
    emit(j, status, message);
    if (!replacing && current.deck.ended) options.onEnd?.();
  }
  function advance() {
    const j = job;
    if (!j || disposed || !ctx || !j.incoming || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    if (j.phase !== 'preparing') {
      if (now >= j.start && j.phase === 'scheduled') emit(j, 'mixing');
      if (job === j && now >= j.end) finish('complete');
      return;
    }
    const out = current.deck, incoming = j.incoming.deck;
    const origin = out.contextTime(0);
    if (origin != null && !(j.guard && j.guard.when <= now)) j.origin = origin;
    protect(j);
    if (incoming.bufferedTo > j.progress) { j.progress = incoming.bufferedTo; j.progressAt = now; }
    if (now - j.progressAt > 30) { finish('failed', 'Incoming audio did not finish buffering'); return; }
    if (j.origin == null) return;
    const after = j.plan.incomingAt + j.plan.duration;
    if (incoming.endAt < after - 1 / rate) { finish('failed', 'Incoming audio is shorter than the planned overlap'); return; }
    if (incoming.bufferedTo < Math.min(after + .5, incoming.endAt) - 1 / rate) return;
    // The requested cue may have passed while rendering. Move to a future beat
    // on the same grid and report the actual, unwrapped outgoing clock.
    const beat = 60 / j.plan.outgoingBpm, requested = j.plan.at;
    const late = Math.max(0, now + safety - j.origin - requested);
    const at = requested + Math.ceil(late / beat) * beat;
    const when = j.origin + at;
    const covered = out.bufferedTo >= at + j.plan.duration - 1 / rate;
    if (!covered && !(j.guard && j.guard.when <= now + safety)) return;
    if (late) j.plan = {...j.plan, at, delaySeconds: at - requested};
    if (j.guard && covered && j.guard.when > now + seam) {
      clearGuard(j);
      reset(current.input.gain, 1);
    }
    const next = j.incoming;
    next.audio();
    next.fader.gain.value = 0;
    j.start = when; j.end = when + j.plan.duration;
    j.phase = 'scheduled';
    if (j.plan.strategy === 'echo') {
      // Echo the phrase actually heard, including a guard already carrying the mix.
      const guard = j.guard && j.guard.when <= when ? j.guard : null;
      const sample = guard?.source.buffer ?? out.captureLoop(Math.min(at, out.bufferedTo), beat / 2);
      if (sample) {
        const phase = guard ? Math.round((when - guard.downbeat) * rate) : sample.length;
        j.echo = ctx.createBufferSource(); j.echo.buffer = echoBuffer(ctx, sample, phase, beat, j.plan.duration, rate);
        j.echo.connect(master); j.echo.start(when);
      } else j.plan = {...j.plan, strategy: 'cut', reason: 'No preceding audio was available for an echo'};
    }
    fadePair(current, next, j.plan, when);
    next.deck.play(when).catch(error => { if (job === j) finish('failed', error.message); });
    j.markers = [marker(when, advance), marker(j.end, advance)];
    emit(j, 'scheduled');
  }
  function transition(score, plan) {
    if (disposed || !current.deck.playing || job || !isTransitionPlan(plan)) {
      const message = job ? 'A transition is already active' : 'A transition needs a playing score and a finite cue';
      return Promise.resolve({status: 'failed', plan, message});
    }
    const j = {text: String(score), plan: {...plan}, markers: [], phase: 'preparing', progress: 0, progressAt: ctx.currentTime};
    const result = new Promise(resolve => { j.resolve = resolve; });
    job = j;
    try {
      j.incoming = voice(options.createWorker());
      j.timer = setInterval(advance, 120);
      emit(j, 'preparing');
      if (job !== j) return result;
      j.incoming.deck.load(j.text, plan.incomingAt, plan.duration + .75);
      advance();
    } catch (error) { if (job === j) finish('failed', error.message); }
    return result;
  }
  return {
    get time() {
      const g = job?.guard;
      return g && g.downbeat <= ctx.currentTime ? g.end - g.seconds + (ctx.currentTime - g.downbeat) % g.seconds : current.deck.time;
    },
    get playing() { return current.deck.playing || !!job?.guard; },
    get ended() { return !job && current.deck.ended; },
    get levels() { return current.deck.levels; },
    get context() { return ctx ?? null; },
    get text() { return current.deck.text; },
    set text(score) { current.deck.text = score; },
    get transitionState() { return job?.state ?? null; },
    unlock() { return current.deck.unlock(); },
    transition,
    cancelTransition() { finish('cancelled'); },
    load(score, at) { finish('cancelled', undefined, true); current.deck.load(score, at); },
    extend(score) { finish('cancelled', undefined, true); current.deck.extend(score); },
    seek(at) { finish('cancelled', undefined, true); current.deck.seek(at); },
    play() { return current.deck.play(); },
    pause() { finish('cancelled', undefined, true); return current.deck.pause(); },
    volume(value) { volume = value; if (master) master.gain.value = value; },
    dispose() {
      if (disposed) return;
      disposed = true;
      finish('cancelled', undefined, true); current.dispose(); master?.disconnect();
      if (ctx && !options.context) ctx.close();
    },
  };
}
