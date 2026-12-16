#!/usr/bin/env node
/**
 * Distorted-twin gate (design 094 § Test plan). Plays every unique attack and Ability in
 * out/pkmn-pokemon-cards.json and every unique Trainer in out/pkmn-trainer-cards.json on the
 * oracle boards three ways (scripts/lib/distorted-twin.mjs): as they are, under Distortion World
 * with the Active Spot and the Bench row exchanged (the isomorphism twin, which must end the same
 * once read back through the swap), and on that board with two decoy fighters per side (the flank
 * twin, whose decoys only a plural text may touch). Flags: distorted:outcome / distorted:error /
 * distorted:flank / distorted:unplayed. A flag a row did not carry in
 * scripts/distorted-baseline.json fails the gate. The rows are spread over one worker per core
 * (AUDIT_WORKERS overrides).
 *
 * Run: pnpm audit:distorted [--update-baseline] [--detail]
 *   --update-baseline  rewrite the baseline from this run (each row keeps its `why`), exit 0
 *   --detail           list every finding, the expectations used and why unplayed rows were refused
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mapOnWorkers } from './lib/task-workers.mjs';
import { DISTORTED_SEEDS, baselineOf, checkDistortedGate, distortedTasks } from './lib/distorted-twin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POKEMON = path.join(ROOT, 'out/pkmn-pokemon-cards.json');
const TRAINERS = path.join(ROOT, 'out/pkmn-trainer-cards.json');
const BASELINE = path.join(ROOT, 'scripts/distorted-baseline.json');

function readJson(file) {
  if (!fs.existsSync(file)) return { error: `${file} missing` };
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: `${file} unreadable: ${e.message}` };
  }
}

const tally = (values) => {
  const out = {};
  for (const value of values) out[value] = (out[value] || 0) + 1;
  return out;
};

function printSummary(rows, seconds) {
  const kinds = tally(rows.map((r) => r.kind));
  const played = rows.filter((r) => !r.unplayed).length;
  console.log(
    `distorted twin: ${rows.length} rows (${Object.entries(kinds)
      .map(([k, n]) => `${n} ${k}`)
      .join(', ')}), ${played} played on all three boards, in ${seconds}s`
  );
  const prompts = { iso: 0 };
  for (const row of rows) {
    prompts.iso += row.prompts.iso;
    for (const [kind, n] of Object.entries(row.prompts.flank)) prompts[`flank ${kind}`] = (prompts[`flank ${kind}`] || 0) + n;
  }
  console.log(`zoneFocus questions: ${Object.entries(prompts).map(([k, n]) => `${k} ${n}`).join(', ')}`);
  console.log(`rows asked on the flank board: ${rows.filter((r) => Object.keys(r.prompts.flank).length).length}`);
  console.log(`rows whose effect made Distortion World leave play: ${rows.filter((r) => r.stadiumLeft).length}`);
  const expected = tally(rows.flatMap((r) => r.expected));
  if (Object.keys(expected).length) {
    console.log('\nDifferences the rulings require (rows):');
    for (const [name, n] of Object.entries(expected).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${name}`);
  }
  console.log('\nFlag                         rows');
  const flags = tally(rows.flatMap((r) => r.flags));
  for (const [flag, n] of Object.entries(flags).sort((a, b) => b[1] - a[1])) console.log(`${flag.padEnd(28)} ${String(n).padStart(5)}`);
}

function printDetail(rows) {
  console.log('\nFindings:');
  for (const row of rows) {
    const seen = new Set();
    for (const f of row.findings) {
      const line = `  ${row.kind} ${row.label}: ${f.flag} — ${f.detail}`;
      if (!seen.has(line)) console.log(line);
      seen.add(line);
    }
  }
  console.log('\nUnplayed, by refusal:');
  const reasons = tally(rows.filter((r) => r.unplayed).map((r) => `${r.kind} ${r.unplayed}`));
  for (const [reason, n] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${reason}`);
}

async function main() {
  const update = process.argv.includes('--update-baseline');
  const pokemon = readJson(POKEMON);
  const trainers = readJson(TRAINERS);
  for (const corpus of [pokemon, trainers]) {
    if (corpus.error) {
      console.error(`${corpus.error} — the corpora are produced by scripts/scrape-pkmncards.mjs.`);
      return 1;
    }
  }
  const started = Date.now();
  const tasks = distortedTasks(pokemon.value, trainers.value);
  const rows = await mapOnWorkers({
    moduleUrl: new URL('./lib/distorted-twin.mjs', import.meta.url).href,
    exportName: 'classifyDistortedTask',
    tasks,
    onProgress: (done, total) => {
      if (done % 1000 === 0) process.stderr.write(`  ${done}/${total} rows\n`);
    },
  });
  printSummary(rows, ((Date.now() - started) / 1000).toFixed(0));
  if (process.argv.includes('--detail')) printDetail(rows);

  const baseline = readJson(BASELINE);
  if (update) {
    const why = Object.fromEntries(Object.entries(baseline.value?.flagged || {}).flatMap(([key, e]) => (e.why ? [[key, e.why]] : [])));
    fs.writeFileSync(BASELINE, `${JSON.stringify(baselineOf(rows, { seeds: DISTORTED_SEEDS, why }), null, 1)}\n`, 'utf8');
    console.log(`\nbaseline written: ${BASELINE}`);
    return 0;
  }
  if (baseline.error) {
    console.error(`\n${baseline.error} — run with --update-baseline to create it.`);
    return 1;
  }
  if (JSON.stringify(baseline.value.seeds) !== JSON.stringify(DISTORTED_SEEDS)) {
    console.error(`\nbaseline is for seeds ${JSON.stringify(baseline.value.seeds)}, this run ${JSON.stringify(DISTORTED_SEEDS)}: refresh with --update-baseline.`);
    return 1;
  }
  const { failures, improvements, warnings } = checkDistortedGate(rows, baseline.value);
  if (improvements.length) {
    console.log(`\n${improvements.length} improvement(s) — refresh with --update-baseline:`);
    for (const line of improvements.slice(0, 40)) console.log(`  ${line}`);
  }
  if (warnings.length) {
    console.log(`\n${warnings.length} warning(s):`);
    for (const line of warnings.slice(0, 40)) console.log(`  ${line}`);
  }
  if (failures.length) {
    console.log(`\nFAILED: ${failures.length} new flag(s)`);
    for (const line of failures) console.log(`  ${line}`);
    console.log('Fix the engine, or name the difference in EXPECTED (a ruling requires it), or list it in design 094 § Deviations and refresh with --update-baseline.');
    return 1;
  }
  console.log('\nPASSED');
  return 0;
}

process.exitCode = await main();
