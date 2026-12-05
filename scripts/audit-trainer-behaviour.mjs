#!/usr/bin/env node
/**
 * Server-behaviour gate for Trainer cards (design 035 slice 12). Classifies every unique
 * Trainer in out/pkmn-trainer-cards.json (scripts/lib/trainer-behaviour.mjs): parse outcome,
 * parsed step kinds with no server executor, and the parsed play condition. Each card is also
 * played on the oracle board and on its evolved twin (scripts/lib/evolved-twin.mjs): a card that
 * ends differently on a board of evolved Pokémon, or shows a player the card under one, gains an
 * `evolved:*` gap. Compares with scripts/trainer-behaviour-baseline.json and exits 1 when a
 * baseline card gains a gap or loses its play condition.
 *
 * Run: pnpm audit:trainers [--update-baseline] [--twin]
 *   --update-baseline  rewrite the baseline from this run (after a legit change), exit 0
 *   --twin             list every evolved-twin finding and why unplayed cards were refused
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  classifyCorpus,
  baselineOf,
  gapTally,
  checkTrainerGate,
} from './lib/trainer-behaviour.mjs';
import { FLAG_UNPLAYED } from './lib/evolved-twin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS = path.join(ROOT, 'out/pkmn-trainer-cards.json');
const BASELINE = path.join(ROOT, 'scripts/trainer-behaviour-baseline.json');

function readJson(file) {
  if (!fs.existsSync(file)) return { error: `${file} missing` };
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: `${file} unreadable: ${e.message}` };
  }
}

function printTwinDetail(classified, unplayed) {
  for (const c of classified) {
    // The unplayed cards are summed by refusal below.
    for (const finding of c.twin.filter((f) => f.flag !== FLAG_UNPLAYED)) console.log(`  ${c.key}: ${finding.flag} — ${finding.detail}`);
  }
  const reasons = {};
  for (const c of unplayed) reasons[c.unplayed] = (reasons[c.unplayed] || 0) + 1;
  console.log('\nUnplayed, by refusal:');
  for (const [reason, n] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${reason}`);
}

function main() {
  const update = process.argv.includes('--update-baseline');
  const corpus = readJson(CORPUS);
  if (corpus.error) {
    console.error(corpus.error);
    return 1;
  }
  const classified = classifyCorpus(corpus.value, { play: true });
  const tally = gapTally(classified);
  const withCondition = classified.filter((c) => c.playCondition).length;
  const unplayed = classified.filter((c) => c.unplayed);
  console.log(`Unique Trainer cards: ${classified.length} (${corpus.value.length} printings)`);
  console.log(`With a parsed play condition: ${withCondition}`);
  console.log(`Played on the evolved twin: ${classified.length - unplayed.length} (${unplayed.length} the oracle board cannot play)`);
  if (process.argv.includes('--twin')) printTwinDetail(classified, unplayed);
  console.log('\nGap tag                                               cards');
  for (const [tag, n] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
    console.log(`${tag.padEnd(52)} ${String(n).padStart(5)}`);
  }

  if (update) {
    fs.writeFileSync(BASELINE, `${JSON.stringify(baselineOf(classified), null, 1)}\n`, 'utf8');
    console.log(`\nbaseline written: ${BASELINE}`);
    return 0;
  }
  const baseline = readJson(BASELINE);
  if (baseline.error) {
    console.error(`\n${baseline.error} — run with --update-baseline to create it.`);
    return 1;
  }
  const { failures, improvements, added } = checkTrainerGate(classified, baseline.value);
  if (added.length) console.log(`\n${added.length} card(s) not in the baseline (new to the corpus).`);
  if (improvements.length) {
    console.log(`\n${improvements.length} improvement(s) — refresh with --update-baseline:`);
    for (const line of improvements.slice(0, 40)) console.log(`  ${line}`);
  }
  if (failures.length) {
    console.log(`\nFAILED: ${failures.length} regression(s)`);
    for (const line of failures) console.log(`  ${line}`);
    for (const c of classified) {
      const fresh = c.twin.filter((finding) => failures.includes(`${c.key}: new gap ${finding.flag}`));
      for (const finding of fresh) console.log(`    ${c.key}: ${finding.detail}`);
    }
    console.log('Legit change (card text edited, step renamed)? Refresh with --update-baseline.');
    return 1;
  }
  console.log('\nPASSED');
  return 0;
}

process.exitCode = main();
