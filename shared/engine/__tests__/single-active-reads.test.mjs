// Design 094 slice 1: "the Active Pokémon" is read through `activeOf(player)` and nowhere else, so
// a side with several Active Pokémon (Distortion World) changes one function, not every reader.
// Lookups of a card by its id in the Active zone are not singular reads and are not matched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE_DIR = fileURLToPath(new URL('..', import.meta.url));
const ACCESSOR = 'pokemon-in-play.mjs';

// The argument of `.find(` / `.filter(` when it asks only "is this card a root?".
const rootPredicate = String.raw`(?:isRoot|\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*(?:isRoot\(\s*\1\s*\)|!\s*\1\??\.attachedTo|\1\??\.attachedTo\s*===?\s*(?:null|undefined)))`;
const rootsHelperCall = String.raw`(?:rootsIn|unattachedIn)\([^()]*(?:\([^()]*\)[^()]*)*\bactive\b[^()]*(?:\([^()]*\)[^()]*)*\)`;

const SINGULAR_ACTIVE_READS = [
  { name: 'active.find(isRoot)', pattern: new RegExp(String.raw`[A-Za-z_$]*[aA]ctive\s*\??\.\s*find\(\s*${rootPredicate}\s*\)`, 'g') },
  {
    name: '(…active || []).find(isRoot)',
    pattern: new RegExp(String.raw`\.active\s*(?:\|\||\?\?)\s*\[\]\s*\)\s*\.find\(\s*${rootPredicate}\s*\)`, 'g'),
  },
  {
    name: 'active.filter(isRoot)[0]',
    pattern: new RegExp(String.raw`[aA]ctive\s*(?:(?:\|\||\?\?)\s*\[\]\s*\))?\s*\??\.\s*filter\(\s*${rootPredicate}\s*\)\s*\[\s*0\s*\]`, 'g'),
  },
  { name: 'rootsIn(…active…)[0]', pattern: new RegExp(String.raw`${rootsHelperCall}\s*\[\s*0\s*\]`, 'g') },
  { name: 'const [x] = rootsIn(…active…)', pattern: new RegExp(String.raw`\[\s*[A-Za-z_$][\w$]*\s*\]\s*=\s*${rootsHelperCall}`, 'g') },
  { name: 'zones.active[0]', pattern: /\bactive\s*\??\.?\s*\[\s*0\s*\]/g },
];

function engineSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : engineSourceFiles(path);
    return entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs') ? [path] : [];
  });
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// `const zone = player.zones.active || []; … zone.find(isRoot)`: a local name for the Active zone.
const ACTIVE_ZONE_ALIAS = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\.active\b(?![\w$])[^;\n]*;/g;

function aliasReads(text) {
  const aliases = new Set([...text.matchAll(ACTIVE_ZONE_ALIAS)].map((match) => match[1]));
  return [...aliases].map((alias) => ({
    name: `${alias}.find(isRoot) on the Active zone`,
    pattern: new RegExp(String.raw`(?<![\w$.])${alias.replace(/\$/g, '\\$')}\s*\??\.\s*find\(\s*${rootPredicate}\s*\)`, 'g'),
  }));
}

function matchesOf(text, rules) {
  return rules.flatMap(({ name, pattern }) => [...text.matchAll(pattern)].map((match) => ({ name, index: match.index })));
}

function singularReadsIn(path) {
  const text = readFileSync(path, 'utf8');
  const found = new Map();
  for (const { name, index } of matchesOf(text, [...SINGULAR_ACTIVE_READS, ...aliasReads(text)])) {
    const line = lineOf(text, index);
    if (!found.has(line)) found.set(line, `${relative(ENGINE_DIR, path)}:${line} ${name}`);
  }
  return [...found.values()];
}

test('the patterns catch every singular-read idiom and leave lookups by id alone', () => {
  const reads = (source) => matchesOf(source, [...SINGULAR_ACTIVE_READS, ...aliasReads(source)]).length;
  for (const source of [
    'const zone = draft.players[id]?.zones?.active || [];\nconst root = zone.find(isRoot);',
    'player.zones?.active?.find(isRoot)',
    'const root = oppActive.find(isRoot);',
    '(draft.players[id]?.zones?.active || []).find(isRoot)',
    'zones.active.find(\n    (c) => isRoot(c)\n  )',
    'zones.active.find((c) => !c.attachedTo)',
    'zones.active.find((card) => card.attachedTo == null)',
    '(player.zones.active || []).filter(isRoot)[0]',
    'rootsIn(draft.players[id]?.zones?.active)[0]',
    'const [attacker] = rootsIn(player.zones.active);',
    'owner.zones?.active?.[0]?.instanceId',
  ]) {
    assert.ok(reads(source) > 0, source);
  }
  for (const source of [
    'zones.active.find((c) => isRoot(c) && c.instanceId === id)',
    'active.find((c) => c.instanceId === instanceId)',
    'rootsIn(zones.active).some(isBig)',
    'player.zones.bench.find(isRoot)',
    'const zone = player.zones.bench;\nconst root = zone.find(isRoot);',
    'const actives = player.zones.activeHolders;\nactives.find(isRoot);',
    'activeOf(player)',
  ]) {
    assert.equal(reads(source), 0, source);
  }
});

test(`engine code reads "the Active Pokémon" only through activeOf (${ACCESSOR})`, () => {
  const offenders = engineSourceFiles(ENGINE_DIR)
    .filter((path) => relative(ENGINE_DIR, path) !== ACCESSOR)
    .flatMap(singularReadsIn);
  assert.deepEqual(offenders, [], `${offenders.length} singular Active reads outside ${ACCESSOR}`);
});
