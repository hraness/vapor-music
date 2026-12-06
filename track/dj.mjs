// The DJ handoff is a normal, complete score. Browser ownership and audio
// scheduling live with the player; the same musical plan runs in Node or a tab.
import {maxTransitionSeconds} from './dj-contract.mjs';
import {documentPath} from './source.mjs';
import {formatKey, parseChord, parseKey} from './theory.mjs';
import {isOpenScore, parseTrack} from './parse.mjs';
import {generate, surprise} from '../compose/generate.mjs';
import {styleNames} from '../compose/styles.mjs';

const scoreLimit = 16384;
const idPattern = /^[A-Za-z0-9._-]{1,128}$/;
const barSeconds = section => section.beatsPerBar * 60 / section.tempo;
const eps = 1e-6;

function sectionAt(performance, at) {
  const section = performance.sections.find(s => at < s.end - eps) ?? performance.sections.at(-1);
  if (!section) throw new RangeError('The score has no performed sections');
  return section;
}
function chordIndex(chords, at) {
  let left = 0, right = chords.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (chords[mid].end <= at + eps) left = mid + 1;
    else right = mid;
  }
  return Math.min(left, chords.length - 1);
}

function position(performance, at) {
  if (!Number.isFinite(at) || at < 0 || at > performance.seconds + eps)
    throw new RangeError('Playback position must lie within the score');
  const section = sectionAt(performance, at);
  const bar = Math.max(0, Math.min(section.bars - 1, Math.floor((at - section.start + eps) / barSeconds(section))));
  return {section, bar};
}

// Perceived activity from performed attacks in the bar, including their
// dynamics. A sustained pad has room for a longer blend than two busy bands.
function energy(performance, section, at) {
  const from = section.start + Math.max(0, Math.floor((at - section.start + eps) / barSeconds(section))) * barSeconds(section);
  const end = Math.min(section.end, from + barSeconds(section)), events = performance.events;
  let left = 0, right = events.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (events[mid].t < from - .03) left = mid + 1;
    else right = mid;
  }
  let strength = 0;
  for (let i = left; i < events.length && events[i].t < end - .03; i++) strength += events[i].vel;
  return Math.min(100, Math.round(25 * strength / section.beatsPerBar));
}

/** A portable snapshot of the musical clock. The owning player adds sessionId. */
export function djContext(score, performance, at) {
  const {section, bar} = position(performance, at);
  const chord = section.chords[chordIndex(section.chords, at)];
  return {version: 1, score, title: performance.track.title, at, seconds: performance.seconds, scene: section.name,
    bar: section.startBar + bar + 1, tempo: section.tempo, key: formatKey(section.key), meter: [...performance.track.meter],
    energy: energy(performance, section, section.start + bar * barSeconds(section)),
    chord: chord?.name ?? null, parts: [...section.playing]};
}

function cues(performance, after, before) {
  const list = [];
  for (const section of performance.sections) {
    if (section.end <= after + eps) continue;
    if (section.start > before + eps) break;
    const length = barSeconds(section);
    const first = Math.max(0, Math.ceil((after - section.start - eps) / length));
    for (let bar = first; bar < section.bars; bar++) {
      const at = section.start + bar * length;
      if (at > before + eps) break;
      list.push({at, section, phrase: bar % 4 === 0, energy: energy(performance, section, at)});
    }
  }
  return list;
}

// Collapse overlapping note intervals before checking a handful of cues. A
// written clip can contain only rests, while a held note can cross many bars.
function soundingIntervals(events) {
  const intervals = [];
  for (const event of events) {
    const last = intervals.at(-1);
    const end = event.t + Math.max(.03, event.d);
    if (last && event.t <= last.end + eps) last.end = Math.max(last.end, end);
    else intervals.push({start: event.t, end});
  }
  return intervals;
}
function audible(intervals, start, duration) {
  let left = 0, right = intervals.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (intervals[mid].end <= start) left = mid + 1;
    else right = mid;
  }
  return left < intervals.length && intervals[left].start < start + duration;
}
function harmonyMatches(a, b, duration) {
  const scale = ({tonic, steps}) => new Set(steps.map(n => (n + tonic) % 12));
  const left = scale(a.section.key), right = scale(b.section.key);
  const common = [...left].filter(n => right.has(n)).length;
  // Check the harmony wherever either score changes chord during the overlap.
  // Compatible keys alone can still place two bass lines a semitone apart.
  if (common < Math.min(left.size, right.size) - 1) return false;
  const aChords = a.section.chords, bChords = b.section.chords;
  let i = chordIndex(aChords, a.at), j = chordIndex(bChords, b.at);
  for (;;) {
    const x = aChords[i], y = bChords[j];
    if (!x || !y) return false;
    const distance = (x.root - y.root + 12) % 12;
    if (![0,3,4,5,7,8,9].includes(distance)) return false;
    if (distance === 0) {
      const leftThird = parseChord(x.symbol, a.section.key).tones[3], rightThird = parseChord(y.symbol, b.section.key).tones[3];
      if (leftThird !== undefined && rightThird !== undefined && leftThird !== rightThird) return false;
    }
    const xEnd = x.end - a.at, yEnd = y.end - b.at;
    const next = Math.min(xEnd, yEnd);
    if (next >= duration - eps) return true;
    if (xEnd <= next + eps) i++;
    if (yEnd <= next + eps) j++;
  }
}

/** Seconds on each deck's natural clock; the outgoing plan starts at a downbeat when available. */
export function planTransition(outgoing, incoming, {at, leadSeconds = 1.25}) {
  const current = position(outgoing, at).section;
  if (!outgoing.events.length || !incoming.events.length) throw new RangeError('A DJ transition needs two audible scores');
  if (!Number.isFinite(leadSeconds) || leadSeconds < 0) throw new RangeError('Preparation time must be nonnegative');
  if (outgoing.seconds <= at + eps) throw new RangeError('The outgoing score has ended');
  const soundingOut = soundingIntervals(outgoing.events), soundingIn = soundingIntervals(incoming.events);
  const earliest = Math.min(at + leadSeconds, outgoing.seconds);
  const outgoingCues = cues(outgoing, earliest, earliest + Math.min(8, 3 * barSeconds(current)));
  // Jump directly to the first sounding bar, including after a long composed rest.
  const firstSound = incoming.events[0].t;
  const {section: opening, bar: firstBar} = position(incoming, Math.min(incoming.seconds, firstSound));
  const firstAt = opening.start + firstBar * barSeconds(opening);
  const incomingCues = cues(incoming, firstAt, firstAt + Math.min(8, 4 * barSeconds(opening)))
    .filter(c => audible(soundingIn, c.at, barSeconds(c.section)));
  const first = incomingCues[0] ?? {at: firstAt, section: opening, energy: 0, phrase: firstBar % 4 === 0};
  const sameMeter = outgoing.track.meter[0] === incoming.track.meter[0] && outgoing.track.meter[1] === incoming.track.meter[1];
  let best, rank = -Infinity;
  for (const a of outgoingCues) for (const b of incomingCues) {
    const length = barSeconds(a.section), incomingLength = barSeconds(b.section);
    // A natural-speed mix may drift at most an eighth of a beat throughout.
    // The loudness envelope is short in dense arrangements or big energy jumps.
    const bars = Math.max(a.energy, b.energy) > 68 || Math.abs(a.energy - b.energy) > 32 ? 1 : 2;
    const available = Math.min(maxTransitionSeconds, a.section.end - a.at, b.section.end - b.at);
    const duration = Math.min(bars, Math.floor((available + eps) / length)) * length;
    if (!duration || !sameMeter || a.section.beatsPerBar !== b.section.beatsPerBar ||
        duration * Math.abs(a.section.tempo - b.section.tempo) / 60 > .125 ||
        duration > b.section.end - b.at + eps || !harmonyMatches(a, b, duration)) continue;
    if (!audible(soundingOut, a.at, duration) || !audible(soundingIn, b.at, duration)) continue;
    const quality = (a.phrase ? 3 : 0) + (b.phrase ? 2 : 0) + duration / length
      - Math.abs(a.energy - b.energy) / 35 - (a.at - earliest) / length - (b.at - firstAt) / incomingLength;
    if (quality > rank) {
      rank = quality;
      best = {version: 1, strategy: 'blend', at: a.at, duration, incomingAt: b.at, barSeconds: length,
        outgoingBpm: a.section.tempo, incomingBpm: b.section.tempo,
        reason: 'Aligned downbeats and compatible harmony over ' + Math.round(duration / length) + (duration > length + eps ? ' bars' : ' bar')};
    }
  }
  // Distant harmonies and different clocks can trade a rhythmic tail instead
  // of layering bass lines. A written drop/stop keeps its sharp arrival.
  // In a very long measure the next bar can be minutes away. Use a meter beat
  // for the tail instead of keeping the submitted track waiting for that bar.
  const atLead = sectionAt(outgoing, earliest);
  const meterBeat = 60 / atLead.tempo * 4 / outgoing.track.meter[1];
  const nextBeat = Math.min(atLead.end, atLead.start + Math.ceil((earliest - atLead.start - eps) / meterBeat) * meterBeat);
  const quantized = outgoingCues[0]?.at ?? (nextBeat < outgoing.seconds - .12 ? nextBeat : null);
  const start = quantized ?? Math.max(at, Math.min(earliest, outgoing.seconds - .12));
  const section = sectionAt(outgoing, start), bpm = section.tempo, beat = 60 / bpm;
  const room = Math.min(outgoing.seconds - start, incoming.seconds - first.at);
  if (!(room > eps)) throw new RangeError('No remaining audio for a transition');
  const previous = outgoing.sections[section.index - 1];
  const ending = Math.abs(start - section.start) < eps ? previous?.into : undefined;
  const drop = /(?:^|\.)(?:drop|stop)\d*(?:\.|$)/.test(ending ?? '');
  if (best && !drop) return best;
  const echo = !drop && quantized !== null && room >= Math.max(.3, Math.min(1.5 * beat, 2)) &&
    audible(soundingOut, Math.max(0, start - beat), beat * 2);
  return {version: 1, strategy: echo ? 'echo' : 'cut', at: start,
    duration: echo ? Math.min(2 * beat, 2, room) : Math.min(.12, beat / 4, room),
    incomingAt: first.at, barSeconds: barSeconds(section), outgoingBpm: bpm, incomingBpm: first.section.tempo,
    reason: echo ? 'Let the outgoing pulse echo over the new downbeat'
      : drop ? 'The written drop gives the new downbeat room' : 'Short handoff with limited room to overlap'};
}

function validContext(context) {
  if (context?.version !== 1 || !Number.isFinite(context.tempo) || context.tempo < 20 || context.tempo > 300 ||
      !Array.isArray(context.meter) || context.meter.length !== 2 || !Number.isInteger(context.meter[0]) ||
      context.meter[0] < 1 || context.meter[0] > 24 || ![2,4,8,16].includes(context.meter[1]))
    throw new RangeError('Expected a version 1 DJ context with tempo, key and meter');
  parseKey(context.key);
}

/** Write an independent score in the current scene's key, tempo and meter. */
export function generateForContext(context, {style, with: cross, seed = 1, title} = {}) {
  validContext(context);
  if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new RangeError('Seed must be a 32-bit unsigned integer');
  const recipe = style ? {style, with: cross} : surprise(seed);
  for (const name of [recipe.style, recipe.with, cross]) if (name && !styleNames.includes(name)) throw new RangeError('Unknown style: ' + name);
  if (cross && !style) throw new RangeError('Choose a rhythm style before crossing another style');
  let score = generate({...recipe, seed, title, key: context.key, tempo: context.tempo});
  const [beats, unit] = context.meter;
  if (beats !== 4 || unit !== 4) score = score.replace('/', '/meter=' + beats + '.' + unit + '/');
  return score;
}

function checkedId(id, name) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new RangeError(name + ' must be 1–128 letters, digits, dots, underscores or dashes');
  return id;
}
function checkedMix(mix) {
  if (!mix) return undefined;
  const names = mix.split('.');
  if (names.length > 2 || !names.every(name => styleNames.includes(name))) throw new RangeError('Unknown style mix');
  return mix;
}
function checkedScore(input) {
  if (typeof input !== 'string' || input.length > scoreLimit * 4) throw new RangeError('Score input is too long');
  const {score} = documentPath(input);
  if (score.length > scoreLimit || !isOpenScore(score) || !score.startsWith('v') || score.split('/').some(line => /^(?:\.|%2e){1,2}$/i.test(line)) || score.includes('\\'))
    throw new RangeError('Submit a compact v19 or later score of at most ' + scoreLimit + ' characters');
  parseTrack(score);
  return score;
}

/** Opening the link addresses one listening session. A plain listening URL has no submit command. */
export function submissionURL(source, {sessionId, requestId = globalThis.crypto.randomUUID(), mix} = {}) {
  const score = checkedScore(source), url = new URL('https://vapor.town');
  url.pathname = '/music/' + score;
  url.searchParams.set('submit', '1');
  url.searchParams.set('session', checkedId(sessionId, 'Session ID'));
  url.searchParams.set('id', checkedId(requestId, 'Request ID'));
  if (checkedMix(mix)) url.searchParams.set('mix', mix);
  if (!readSubmission(url)) throw new RangeError('Score cannot be represented by a submission URL');
  return url.href;
}

/** Return a bounded versioned request, or null for an ordinary or malformed link. */
export function readSubmission(input) {
  try {
    if (String(input).length > 4 * scoreLimit) return null;
    const url = new URL(input, 'https://vapor.town'), q = url.searchParams;
    if (!['https:', 'http:'].includes(url.protocol) || !url.pathname.startsWith('/music/') || q.get('submit') !== '1' ||
        ['submit','session','id','mix'].some(key => q.getAll(key).length > 1)) return null;
    const sessionId = checkedId(q.get('session'), 'Session ID'), requestId = checkedId(q.get('id'), 'Request ID');
    const score = checkedScore(url.pathname.slice('/music/'.length) + url.hash);
    const mix = checkedMix(q.get('mix'));
    return {version: 1, sessionId, requestId, score, ...(mix ? {mix} : {})};
  } catch { return null; }
}
