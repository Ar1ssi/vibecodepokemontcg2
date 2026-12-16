import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// The overlay's HP pill (card-inspector.mjs buildHpPill) shows the HP the server judges a Pokémon
// by; a modifier tints it and its tooltip names the sources. Model shapes are minimal fixtures.

let dom;
before(() => {
  dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
});
after(() => {
  delete globalThis.window;
  delete globalThis.document;
});

const { buildHpPill } = await import('../card-inspector.mjs');

const model = (props) => ({ kind: 'pokemon', type: null, damage: 0, hp: 150, hpPrinted: 150, hpParts: [], ...props });

describe('buildHpPill', () => {
  it('an unmodified HP is the plain number with no tint or delta', () => {
    const pill = buildHpPill(model());
    assert.equal(pill.querySelector('.ptcg-hp__num').textContent, '150');
    assert.equal(pill.querySelector('.ptcg-hp__delta'), null);
    assert.equal(pill.classList.contains('ptcg-hp--up') || pill.classList.contains('ptcg-hp--down'), false);
    assert.equal(pill.title, '150 HP');
  });

  it('a bonus shows the new HP, a green delta and every source in the tooltip', () => {
    const pill = buildHpPill(
      model({
        hp: 220,
        hpPrinted: 150,
        damage: 30,
        hpParts: [
          { kind: 'stadium', name: 'Test Stadium', amount: 20 },
          { kind: 'tool', name: 'Bravery Charm', amount: 50 },
        ],
      })
    );
    assert.equal(pill.querySelector('.ptcg-hp__num').textContent, '220');
    assert.equal(pill.querySelector('.ptcg-hp__delta').textContent, '+70');
    assert.ok(pill.classList.contains('ptcg-hp--up'));
    assert.equal(pill.title, '220 HP (printed 150)\n+20 Test Stadium\n+50 Bravery Charm\n30 damage on it');
  });

  it('a penalty is red with a minus sign', () => {
    const pill = buildHpPill(
      model({ hp: 240, hpPrinted: 340, hpParts: [{ kind: 'tool', name: 'Hero’s Medal', amount: -100 }] })
    );
    assert.equal(pill.querySelector('.ptcg-hp__delta').textContent, '−100');
    assert.ok(pill.classList.contains('ptcg-hp--down'));
    assert.equal(pill.title, '240 HP (printed 340)\n−100 Hero’s Medal');
  });

  it('sources that cancel out leave no delta, but the tooltip still names them', () => {
    const pill = buildHpPill(
      model({
        hpParts: [
          { kind: 'tool', name: 'Bravery Charm', amount: 50 },
          { kind: 'stadium', name: 'Test Stadium', amount: -50 },
        ],
      })
    );
    assert.equal(pill.querySelector('.ptcg-hp__delta'), null);
    assert.equal(pill.title, '150 HP (printed 150)\n+50 Bravery Charm\n−50 Test Stadium');
  });
});
