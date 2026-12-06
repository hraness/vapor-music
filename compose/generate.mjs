import {styles, styleNames} from './styles.mjs';
import {writeLine} from './melody.mjs';
import {writeEnding} from './transitions.mjs';
import {parseKey, parseChord} from '../track/theory.mjs';
import {parseTrack, formatTrack, version} from '../track/parse.mjs';
import {readChords} from '../track/clips.mjs';
import {lane as laneId} from '../track/catalog.mjs';

// The generator writes a complete score in the open language from a style
// recipe and a seed. Everything it decides ends up as text in the URL, so
// what it made can be read, edited and continued by anyone.

export function randomSource(seed) {
  let state = (seed >>> 0) || 1;
  const next = () => {
    let t = (state = (state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.pick = list => list[Math.floor(next() * list.length)];
  next.range = ([lo, hi]) => Math.round(lo + next() * (hi - lo));
  next.chance = p => next() < p;
  return next;
}

const titleWords = {
  first: ['Night', 'Glass', 'Quiet', 'Soft', 'Low', 'Blue', 'Slow', 'Warm', 'Pale', 'Far', 'Salt', 'Paper', 'Neon', 'Velvet', 'Silver', 'Amber',
    'Early', 'Late', 'Hollow', 'Open', 'Still', 'Gold', 'Green', 'Small', 'Long', 'Bright', 'Dim', 'Half', 'Last', 'First'],
  second: ['Bus', 'Tide', 'Harbor', 'Window', 'Engine', 'Garden', 'Signal', 'Station', 'River', 'Hours', 'Light', 'Weather', 'Rooms', 'Static',
    'Arcade', 'Coast', 'Orbit', 'Stairs', 'Pool', 'Lantern', 'Avenue', 'Machine', 'Meadow', 'Circuit', 'Shore', 'Mirror', 'Letter', 'Motel',
    'Summer', 'Field']
};

/**
 * Write a new score.
 *   style   a name from compose/styles.mjs (default: club)
 *   with    a second style to cross it with: the first keeps its rhythm section, the second gives harmony and colour
 *   seed    any integer; the same options and seed always write the same score
 *   key, tempo, title   fixed choices, when the caller has them
 * Returns the score as URL text (`v19.Title/…`).
 */
export function generate({style = styleNames[0], with: cross = null, seed = 1, key = null, tempo = null, title = null} = {}) {
  const r = randomSource(seed * 2654435761 + 97);
  const rhythm = styles[style] ?? styles[styleNames[0]], colour = styles[cross] ?? rhythm;
  const hybrid = colour !== rhythm;
  // In a hybrid the drums, bass and tempo come from one recipe; keys, pads, melody and harmony from the other.
  const isRhythm = s => s.id === 'drums' || s.id === 'bass' || s.id === 'perc';
  const seats = hybrid ? [...rhythm.seats.filter(isRhythm), ...colour.seats.filter(s => !isRhythm(s))] : rhythm.seats;
  const keyText = key ?? r.pick(colour.tonics) + (m => m === 'maj' ? '' : m === 'min' ? 'm' : '.' + m)(r.pick(colour.modes));
  const trackKey = parseKey(keyText);
  const bpm = tempo ?? r.range(rhythm.tempo);
  const lines = ['v' + version + '.' + (title ?? r.pick(titleWords.first) + ' ' + r.pick(titleWords.second)).replace(/[^A-Za-z0-9]+/g, '-')];
  lines.push('tempo=' + bpm, 'key=' + keyText);
  if (rhythm.swing) lines.push('swing=' + r.range(rhythm.swing));
  if (rhythm.shuffle) lines.push('shuffle=' + r.range(rhythm.shuffle));
  if (colour.human !== undefined) lines.push('human=' + colour.human);
  lines.push('seed=' + ((seed >>> 0) || 1));
  lines.push('space=' + colour.space);
  if (colour.echo) lines.push('echo=' + colour.echo);
  if (colour.master) lines.push('master=' + colour.master);

  // Fill the seats.
  const band = [];
  for (const s of seats) {
    if (!r.chance(s.chance ?? 1)) continue;
    band.push({id: s.id, inst: r.pick(s.inst), clip: s.clip ? r.pick(s.clip) : null, write: s.write ?? null, in: s.in ?? 'gbp'});
  }
  for (const part of band) lines.push(part.id + ':' + part.inst);

  // Harmony: a home progression and a contrasting one.
  const home = r.pick(colour.chords), away = r.pick(colour.bridge);
  const barsOf = text => Math.max(4, readChords(text).length);
  const chordsFor = text => { const bars = readChords(text); return Array.from({length: barsOf(text)}, (_, i) => parseChord(bars[i % bars.length][0].symbol, trackKey)); };
  const drums = band.find(p => p.id === 'drums');

  // Lines are written once against each progression so a part keeps its tune whenever the harmony returns.
  const written = new Map();
  const lineFor = (part, progression, variant) => {
    const id = part.id + '|' + progression + '|' + variant;
    if (!written.has(id)) {
      const other = [...written.entries()].find(([k]) => k.endsWith('|' + progression + '|' + variant))?.[1];
      written.set(id, writeLine({kind: part.write, key: trackKey, chords: chordsFor(progression), seed: seed * 31 + band.indexOf(part) * 7 + variant * 131,
        triplet: !!rhythm.swing, against: other?.degrees ?? null}));
    }
    return written.get(id).text;
  };
  const scene = (name, where, progression, extra = {}, variant = 0) => {
    const fields = new Map([['chords', progression]]);
    for (const part of band) fields.set(part.id, part.in.includes(where) ? (part.write ? lineFor(part, progression, variant) : part.clip) : '.');
    for (const [word, value] of Object.entries(extra)) fields.set(word, value);
    return {name, fields};
  };
  const quiet = band.filter(p => p.in.includes('i')).length, breakable = band.filter(p => p.in.includes('k')).length;
  const scenes = [];
  const add = (name, where, progression, next, extra = {}, variant = 0) => {
    const section = scene(name, where, progression, extra, variant);
    const sounding = drums?.in.includes(where);
    const entering = !sounding && drums?.in.includes(next);
    writeEnding(section.fields, r, {
      kit: (sounding || entering) ? drums.id : null, groove: drums?.clip,
      entering, lift: name === 'Break', repeat: name === 'A'
    });
    scenes.push(section);
  };
  if (quiet) add('Intro', 'i', home, 'g');
  add('A', 'g', home, 'g');
  add('B', 'b', away, 'g', {}, 1);
  if (breakable) add('Break', 'k', home, 'p', {energy: '55'});
  add('Peak', 'p', home, 'b', {energy: '100'});
  if (quiet) scenes.push(scene('Out', 'i', home, {into: 'fade'}));
  lines.push(...writeScenes(scenes, [], band.filter(p => p.id === 'drums' || p.id === 'perc').map(p => p.id)));
  const form = [quiet && 'Intro', 'A', 'A', 'B', 'A', breakable && 'Break', 'Peak', 'B', 'Peak', quiet && 'Out'].filter(Boolean);
  lines.push('form=' + form.join('.'));
  const text = lines.join('/');
  // Round-trip through the parser so what is returned is exactly what a reader will see.
  return formatTrack(parseTrack(text));
}

const sceneDefaults = {into: 'none', energy: '100'};
/**
 * Write scenes as text, each as its differences from the earlier scene it most resembles.
 * `scenes` is [{name, fields: Map(target → value)}]; a part that rests is written `.`.
 */
export function writeScenes(scenes, earlier = [], kitIds = []) {
  const known = [...earlier], lines = [];
  const kitOfLane = key => {
    const [id, sub] = key.split('.');
    return sub && kitIds.includes(id) && laneId(sub) ? id : null;
  };
  for (const {name, fields} of scenes) {
    // A dotted lane can mute a drum from either an idiom or a literal kit clip.
    const full = [...fields].filter(([key, value]) => {
      if (value !== '.') return value !== sceneDefaults[key];
      const clip = fields.get(kitOfLane(key));
      return clip && clip !== '.';
    });
    let shortest = full.map(([key, value]) => key + ':' + value).join(';');
    for (const base of known) {
      const overrides = [base.name];
      const reset = new Set(kitIds.filter(id => fields.get(id) !== base.fields.get(id)));
      for (const key of base.fields.keys()) {
        const kit = kitOfLane(key);
        if (kit && !fields.has(key)) reset.add(kit);
      }
      // Writing a kit clip resets all inherited lanes. Restate the target's
      // overrides along with it, including any deliberately silenced lane.
      const keys = new Set([...fields.keys(), ...base.fields.keys(), ...reset]);
      for (const key of keys) {
        const mine = fields.get(key) ?? sceneDefaults[key] ?? '.', theirs = base.fields.get(key) ?? sceneDefaults[key] ?? '.';
        const kit = kitOfLane(key);
        const changed = reset.has(kit) ? fields.has(key)
          : mine !== theirs || reset.has(key) || (kit && fields.has(key) !== base.fields.has(key));
        if (changed) overrides.push(key + ':' + mine);
      }
      const line = overrides.join(';');
      if (line.length < shortest.length) shortest = line;
    }
    lines.push(name + '=' + shortest);
    known.push({name, fields});
  }
  return lines;
}

/** A style for a listener who did not ask for one: usually the house style, sometimes anything, sometimes a cross. */
export function surprise(seed) {
  const r = randomSource(seed * 40503 + 11);
  const roll = r();
  if (roll < .4) return {style: styleNames[0], seed};
  const style = r.pick(styleNames);
  if (roll < .8) return {style, seed};
  return {style, with: r.pick(styleNames.filter(name => name !== style)), seed};
}
