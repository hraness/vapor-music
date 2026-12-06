import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlayback} from '../audio/play.mjs';
import {createRenderer} from '../audio/mixer.mjs';
import {perform} from '../track/perform.mjs';
import {parseTrack} from '../track/parse.mjs';

const rate = 44100;
const source = 'v19.Out/tempo=120/human=0/keys:epiano/A=chords:Am;keys:x-x-x---;bars:4';
const next = 'v19.In/tempo=120/human=0/pad:warm/A=chords:C;pad:x;bars:4';
const pcm = score => createRenderer(perform(parseTrack(score)), {rate}).render(rate * 4);
const outgoing = pcm(source), incoming = pcm(next);
const plan = (strategy, args) => ({version: 1, strategy, at: 1, duration: .6, incomingAt: .25, outgoingBpm: 120, incomingBpm: 120, ...args});

// Stand-ins record the actual graph, buffers, automation and sample-clock markers
// scheduled by the two decks. Workers deliver stereo PCM from the package renderer.
function stage() {
  const param = () => ({
    value: 1, changes: [],
    setValueAtTime(v, t) { this.changes.push({v,t}); },
    linearRampToValueAtTime(v,t) { this.changes.push({v,t,ramp:true}); },
    setValueCurveAtTime(values, at, duration) {
      values.forEach((v,i) => this.changes.push({v, t: at + duration*i/(values.length-1), ramp:i>0}));
    },
    cancelScheduledValues(t) { this.changes = this.changes.filter(e => e.t < t); },
    at(t) {
      let v=this.value, when=0;
      for (const e of this.changes) {
        if (e.t > t) return !e.ramp || e.t === when ? v : v+(e.v-v)*(t-when)/(e.t-when);
        v=e.v; when=e.t;
      }
      return v;
    },
  });
  const node = () => ({connect(target) { this.target=target; }, disconnect() { this.target=null; }});
  const context = {
    currentTime: 0, state: 'suspended', destination: node(), sources: [], gains: [],
    async resume() { this.state='running'; },
    createGain() { const g={...node(), gain:param()}; this.gains.push(g); return g; },
    createBiquadFilter() { return {...node(), gain:{...param(),value:0}, frequency:param()}; },
    createBuffer(channels, length, sampleRate) {
      const data=Array.from({length:channels},()=>new Float32Array(length));
      return {length, sampleRate, getChannelData: ch=>data[ch]};
    },
    createBufferSource() {
      const s={...node(), start(t, offset=0) { this.when=t; this.offset=offset; }, stop() { this.stopped=true; }};
      this.sources.push(s); return s;
    },
    advance(time) {
      this.currentTime=time;
      for (const s of this.sources) if (!s.stopped && s.onended && s.when + s.buffer.length/rate <= time) {
        s.stopped=true; s.onended();
      }
    },
    drySample(t) {
      let sample=0;
      for (const s of this.sources) {
        if (!s.target || s.stopped || t < s.when || !s.buffer) continue;
        let position=Math.floor((t-s.when+s.offset)*rate);
        if(s.loop) position%=s.buffer.length;
        if(position>=s.buffer.length) continue;
        let gain=1, n=s.target;
        while(n && n!==this.destination) { if(n.gain && n.type!=='lowshelf') gain*=n.gain.at(t); n=n.target; }
        if(n) sample+=gain*s.buffer.getChannelData(0)[position];
      }
      return sample;
    }
  };
  const workers=[], events=[]; let ends=0;
  function worker() {
    const w={messages:[], postMessage(m){this.messages.push(m);}, terminate(){this.terminated=true;},
      send(type, data) {
        const id=this.messages.findLast(m=>m.type==='load').id;
        this.onmessage({data:{id,type,...data}});
      },
      chunk(data, from=0, seconds=2) {
        const offset=Math.round(from*rate), end=offset+Math.round(seconds*rate);
        this.send('chunk',{at:from,left:data[0].slice(offset,end),right:data[1].slice(offset,end),levels:[.3]});
      }};
    workers.push(w); return w;
  }
  const playback=createPlayback({context, worker:worker(), createWorker:worker, onTransition:s=>events.push(s), onEnd:()=>ends++});
  return {playback, context, workers, events, get ends(){return ends;},
    async start() {
      playback.load(source); workers[0].chunk(outgoing); await playback.play();
    }};
}
const rms = data => Math.sqrt(data.reduce((a,x)=>a+x*x,0)/data.length);

test('unlock is silent; two independently rendered decks hand off on one clock for each strategy', async () => {
  const levels = {};
  for (const strategy of ['blend','cut','echo']) {
    const s=stage(), p=s.playback, ctx=s.context;
    try {
      await p.unlock();
      assert.equal(ctx.state,'running'); assert.equal(p.playing,false); assert.equal(ctx.sources.length,0);
      await s.start();
      const mix=p.transition(next,plan(strategy));
      const queued=s.workers[1];
      assert.equal(queued.messages[0].from,.25);
      assert.ok(queued.messages[0].prebuffer>=.6);
      assert.equal(p.transitionState.phase,'preparing');
      queued.chunk(incoming,.25,.4);
      assert.equal(p.transitionState.phase,'preparing','partial incoming PCM cannot fade the outgoing');
      queued.chunk(incoming,.65,1.2);
      assert.equal(p.transitionState.phase,'scheduled');
      assert.equal(p.text,source);
      const start=1.06, end=start+.6;
      ctx.advance(start+.001);
      assert.equal(p.transitionState.phase,'mixing');
      const blocks=[];
      for(let t=start-.04;t<end+.04;t+=.02) {
        const samples=Array.from({length:256},(_,i)=>ctx.drySample(t+i/rate));
        assert(samples.every(x=>Number.isFinite(x)&&Math.abs(x)<=1.001),'finite peak-bounded mix');
        blocks.push(rms(samples));
      }
      assert(Math.min(...blocks)>.0005,'both sides of the join carry audible PCM');
      levels[strategy]=blocks;
      if(strategy==='echo') {
        const wet=ctx.sources.find(s=>s.when===start && s.buffer.length===Math.round(.6*rate));
        assert(wet,'a finite printed echo starts on the incoming downbeat');
        const taps=wet.buffer.getChannelData(0), beat=Math.round(.25*rate), pos=Math.round(.12*rate);
        assert(Math.abs(taps[pos])>.00001);
        assert(Math.abs(taps[pos+beat]/taps[pos]-.58)<1e-4,'second half-beat echo decays');
      }
      ctx.advance(end+.001);
      assert.equal((await mix).status,'complete');
      assert.equal(p.transitionState,null); assert.equal(p.text,next);
      assert(Math.abs(p.time-(.25+.601))<1/rate);
      assert.equal(s.workers[0].terminated,true); assert(!queued.terminated);
      assert.deepEqual(s.events.map(e=>e.phase),['preparing','scheduled','mixing','complete']);
      assert.equal(s.ends,0);
    } finally {p.dispose();}
  }
  assert.notDeepEqual(levels.cut,levels.echo);
  assert.notDeepEqual(levels.blend,levels.cut);
});

test('a late incoming worker leaves already scheduled, audible outgoing PCM across runout and reports the recovered beat', async () => {
  const s=stage(),p=s.playback;
  try {
    await s.start();
    const cue=plan('blend',{at:.75,duration:.5});
    const promise=p.transition(next,cue);
    const guard=s.context.sources.find(source=>source.loop && !source.stopped);
    assert(guard && rms(guard.buffer.getChannelData(0))>.005);
    s.workers[0].send('end',{at:2,epoch:0});
    s.context.advance(2.7);
    const held=Array.from({length:512},(_,i)=>s.context.drySample(2.65+i/rate));
    assert(rms(held)>.001,'the outgoing phrase survives runout without a new worker message');
    s.workers[1].chunk(incoming,.25,2);
    const actual=p.transitionState.plan;
    assert.equal(p.transitionState.phase,'scheduled');
    assert(actual.at>2.7 && actual.delaySeconds===actual.at-cue.at);
    assert.equal(actual.delaySeconds%(.5),0);
    s.context.advance(actual.at+.06+cue.duration+.001);
    assert.equal((await promise).status,'complete'); assert.equal(s.ends,0);
    assert.equal(p.text,next);
  } finally {p.dispose();}
});

test('transport invalidation and incoming errors discard stale audio and preserve the current score', async () => {
  for(const operation of ['cancel','pause','seek','load','worker error','dispose']) {
    const s=stage(),p=s.playback;
    try {
      await s.start();
      const result=p.transition(next,plan('cut')); const pending=s.workers[1];
      if(operation==='cancel') p.cancelTransition();
      if(operation==='pause') await p.pause();
      if(operation==='seek') p.seek(1);
      if(operation==='load') p.load(source);
      if(operation==='worker error') pending.send('error',{message:'Could not render'});
      if(operation==='dispose') p.dispose();
      const expected=operation==='worker error'?'failed':'cancelled';
      assert.equal((await result).status,expected); assert.equal(s.events.at(-1).phase,expected);
      assert(pending.terminated); const before=s.context.sources.length; pending.chunk(incoming,.25);
      assert.equal(s.context.sources.length,before); assert.equal(p.text,source); assert.equal(p.transitionState,null);
      if(operation==='pause') assert.equal(p.playing,false);
    } finally {p.dispose();}
  }
});

test('cancelling in an audible overlap keeps the outgoing clock and ignores retired markers', async () => {
  const s = stage(), p = s.playback;
  try {
    await s.start();
    const mix = p.transition(next, plan('blend'));
    s.workers[1].chunk(incoming, .25, 2);
    s.context.advance(1.25);
    assert.equal(p.transitionState.phase, 'mixing');
    const before = p.time;
    p.cancelTransition();
    assert.equal((await mix).status, 'cancelled');
    assert.equal(p.time, before);
    assert.equal(p.playing, true);
    s.context.advance(1.9);
    assert.equal(p.text, source);
    assert.equal(p.transitionState, null);
    assert.deepEqual(s.events.map(e => e.phase), ['preparing', 'scheduled', 'mixing', 'cancelled']);
  } finally { p.dispose(); }
});

test('late echo prints decaying half-beat taps from the guard even after the original renderer ended', async () => {
  const s = stage(), p = s.playback;
  try {
    await s.start();
    const cue = plan('echo', {at: .75, duration: .6});
    const handoff = p.transition(next, cue);
    s.workers[0].send('end', {at: 2, epoch: 0});
    s.context.advance(2.7);
    await new Promise(resolve => setTimeout(resolve, 150));
    s.workers[1].chunk(incoming, .25, 2);
    const actual = p.transitionState.plan;
    const tap = s.context.sources.find(source => !source.loop && source.buffer.length === Math.round(.6 * rate));
    const printed = tap.buffer.getChannelData(0);
    const i = Math.round(.12 * rate);
    assert(Math.abs(printed[i]) > 1e-5);
    assert(Math.abs(printed[i+rate/4]/printed[i] - .58) < 1e-4);
    s.context.advance(.06 + actual.at + actual.duration + .001);
    assert.equal((await handoff).status, 'complete');
  } finally { p.dispose(); }
});
