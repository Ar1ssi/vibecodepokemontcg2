#!/usr/bin/env node
/**
 * Ability behaviour gate (design 034 slice 7). Runs every printed ability in
 * out/pkmn-pokemon-cards.json through useAbility (scripts/lib/oracle-harness.mjs), classes each row
 * runs / partial / dead / consumed / unconsumed / unparsed (scripts/lib/ability-behaviour.mjs; passive
 * rows are split by the reader probes in scripts/lib/ability-passive-probe.mjs), and ratchets the
 * per-family class shares against scripts/ability-behaviour-baseline.json. Exits 1 when a family's
 * runs share falls or its dead / unconsumed / unparsed share rises, or when a family claimed in
 * EXECUTED_ABILITY_FAMILIES has under half its rows running or read (D136). Each Ability is also
 * run on the evolved twin of the oracle board (scripts/lib/evolved-twin.mjs): a new `evolved:*`
 * flag on a row fails the gate. The cards are spread over one worker per core (AUDIT_WORKERS
 * overrides).
 *
 * Run: pnpm audit:abilities [--update-baseline] [--rows]
 *   --update-baseline  rewrite the baseline from this run (after a legit change), exit 0
 *   --rows             also write every classed row to out/ability-behaviour-rows.json
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mapOnWorkers } from './lib/task-workers.mjs';
import {
  BEHAVIOUR_CLASSES,
  abilityTasks,
  classCounts,
  totalCounts,
  checkBehaviourGate,
  checkExecutedClaims,
  checkFlagGate,
  flaggedOf,
} from './lib/ability-behaviour.mjs';
import { EXECUTED_ABILITY_FAMILIES } from './lib/executed-families.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS = path.join(ROOT, 'out/pkmn-pokemon-cards.json');
const BASELINE = path.join(ROOT, 'scripts/ability-behaviour-baseline.json');
const ROWS_OUT = path.join(ROOT, 'out/ability-behaviour-rows.json');

function readBaseline() {
  if (!fs.existsSync(BASELINE)) return { error: `${BASELINE} missing` };
  try {
    const file = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
    return { baseline: file.families, flagged: file.flagged || {} };
  } catch (e) {
    return { error: `${BASELINE} unreadable: ${e.message}` };
  }
}

function printTable(counts) {
  const header = [
    'family'.padEnd(28),
    'n'.padStart(5),
    ...BEHAVIOUR_CLASSES.map((k) => k.padStart(9)),
  ];
  console.log(header.join(''));
  const line = (name, c) =>
    console.log(
      [
        name.padEnd(28),
        String(c.n).padStart(5),
        ...BEHAVIOUR_CLASSES.map((k) => String(c[k]).padStart(9)),
      ].join('')
    );
  for (const [family, c] of Object.entries(counts).sort(
    (a, b) => b[1].n - a[1].n
  ))
    line(family, c);
  line('TOTAL', totalCounts(counts));
}

async function main() {
  const update = process.argv.includes('--update-baseline');
  if (!fs.existsSync(CORPUS)) {
    console.error(
      `${CORPUS} missing — the corpus is produced by scripts/scrape-pkmncards.mjs.`
    );
    process.exit(1);
  }
  const corpus = JSON.parse(fs.readFileSync(CORPUS, 'utf8'));
  const started = Date.now();
  const perCard = await mapOnWorkers({
    moduleUrl: new URL('./lib/ability-behaviour.mjs', import.meta.url).href,
    exportName: 'classifyAbilityTask',
    tasks: abilityTasks(corpus),
  });
  const rows = perCard
    .flat()
    .sort((a, b) => a.at - b.at)
    .flatMap((entry) => entry.rows);
  const counts = classCounts(rows);
  console.log(
    `ability behaviour: ${rows.length} rows in ${((Date.now() - started) / 1000).toFixed(0)}s\n`
  );
  printTable(counts);
  if (process.argv.includes('--rows')) {
    const out = rows.map(
      ({ card, set, number, name, family, behaviour, unexecutable, reads, flags, twin, tags, errors }) => ({
        card,
        set,
        number,
        name,
        family,
        behaviour,
        unexecutable,
        reads,
        flags,
        twin,
        tags,
        errors,
      })
    );
    fs.writeFileSync(ROWS_OUT, JSON.stringify(out));
  }

  if (update) {
    const sorted = Object.fromEntries(
      Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))
    );
    fs.writeFileSync(
      BASELINE,
      JSON.stringify(
        {
          corpusRows: rows.length,
          totals: totalCounts(counts),
          families: sorted,
          flagged: flaggedOf(rows),
        },
        null,
        2
      ) + '\n'
    );
    console.log(`\nbaseline written: ${BASELINE}`);
  }

  const { baseline, flagged, error } = update
    ? { baseline: counts, flagged: flaggedOf(rows) }
    : readBaseline();
  if (error) {
    console.error(`\n${error} — run with --update-baseline to create it.`);
    process.exit(1);
  }
  const gate = checkBehaviourGate(counts, baseline);
  const claims = checkExecutedClaims(counts, EXECUTED_ABILITY_FAMILIES);
  // Named per-row findings (clause / typography / evolved-stack / evolved-twin), see rowFlags.
  const flagGate = checkFlagGate(rows, flagged);
  const flagTotals = {};
  for (const entry of Object.values(flaggedOf(rows)))
    for (const flag of entry.flags) {
      const kind = flag.replace(/^(clause|typography|stack-\w+):.*/, '$1');
      flagTotals[kind] = (flagTotals[kind] || 0) + 1;
    }
  console.log(`
flagged rows by kind: ${JSON.stringify(flagTotals)}`);
  for (const line of flagGate.improvements.slice(0, 40)) console.log(`IMPROVED ${line}`);
  const failures = [...gate.failures, ...claims.failures, ...flagGate.failures];
  const warnings = [...gate.warnings, ...claims.warnings];
  for (const w of warnings) console.log(`WARN ${w}`);
  for (const f of failures) console.log(`FAIL ${f}`);
  console.log(
    `\n${failures.length ? 'FAILED' : 'PASSED'}: ${failures.length} failure(s), ${warnings.length} warning(s)`
  );
  if (failures.length) process.exit(1);
}

await main();
