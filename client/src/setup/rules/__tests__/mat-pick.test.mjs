import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatPickEntry, findMatPickHit, planMatToggle } from '../mat-pick.mjs';

class MockElement {
  constructor(tagName = 'div', parent = null) {
    this.tagName = tagName.toUpperCase();
    this.parentElement = parent;
    this.children = [];
    this.style = {};
    if (parent) parent.children.push(this);
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (selector === '.mat-holo' && cur.classList?.contains('mat-holo')) return cur;
      if (selector === '.play-container' && cur.classList?.contains('play-container')) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  addEventListener(event, handler, useCapture = false) {
    if (!this._listeners) this._listeners = new Map();
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push({ handler, useCapture });
  }
  removeEventListener(event, handler, useCapture = false) {
    if (!this._listeners?.has(event)) return;
    const arr = this._listeners.get(event);
    this._listeners.set(event, arr.filter((l) => l.handler !== handler));
  }
  dispatchEvent(event) {
    if (!this._listeners?.has(event.type)) return;
    const arr = this._listeners.get(event.type);
    for (const { handler } of [...arr]) {
      handler(event);
    }
  }
}

class MockClassList {
  constructor(classes = []) {
    this.classes = new Set(classes);
  }
  contains(c) {
    return this.classes.has(c);
  }
  add(c) {
    this.classes.add(c);
  }
  remove(c) {
    this.classes.delete(c);
  }
}

function createHoloCardFixture(card) {
  // Structure:
  // .play-container
  //   -> .mat-holo (wrapper)
  //        -> .card__rotator
  //             -> img (card.image)
  //             -> .card__shine
  //             -> .card__glare
  const container = new MockElement('div');
  container.classList = new MockClassList(['play-container']);

  const holo = new MockElement('div', container);
  holo.classList = new MockClassList(['mat-holo']);

  const rotator = new MockElement('div', holo);
  rotator.classList = new MockClassList(['card__rotator']);

  const img = new MockElement('img', rotator);
  img.card = card;
  card.image = img;
  card.wrapper = holo;

  const shine = new MockElement('div', rotator);
  shine.classList = new MockClassList(['card__shine']);

  const glare = new MockElement('div', rotator);
  glare.classList = new MockClassList(['card__glare']);

  return { container, holo, rotator, img, shine, glare };
}

function createPlainCardFixture(card) {
  const container = new MockElement('div');
  container.classList = new MockClassList(['play-container']);

  const img = new MockElement('img', container);
  img.card = card;
  card.image = img;

  return { container, img };
}

test('reproduce bug: old matcher fails on holo shine and rotator', () => {
  const card = { name: 'Charmander', stage: 'Basic' };
  const fixture = createHoloCardFixture(card);

  // The old matcher only checked: e.img === target || e.img.contains(target)
  const oldMatcher = (entries, target) => {
    const hit = entries.find((e) => e.img === target || e.img.contains?.(target));
    return hit?.card || null;
  };

  const oldEntries = [{ card, img: card.image }];

  // Clicking on shine (top layer in rotator)
  assert.equal(oldMatcher(oldEntries, fixture.shine), null, 'Old matcher fails on holo shine click');
  // Clicking on holo wrapper
  assert.equal(oldMatcher(oldEntries, fixture.holo), null, 'Old matcher fails on holo wrapper click');
  // Clicking on play container
  assert.equal(oldMatcher(oldEntries, fixture.container), null, 'Old matcher fails on play container click');
});

test('buildMatPickEntry: resolves targetEl to holo wrapper when present', () => {
  const card = { name: 'Charmander', stage: 'Basic' };
  const fixture = createHoloCardFixture(card);
  const entry = buildMatPickEntry(card);

  assert.equal(entry.card, card);
  assert.equal(entry.img, fixture.img);
  assert.equal(entry.targetEl, fixture.holo);
  assert.equal(entry.container, fixture.container);
});

test('buildMatPickEntry: resolves targetEl to bare img for plain cards', () => {
  const card = { name: 'Pidgey', stage: 'Basic' };
  const fixture = createPlainCardFixture(card);
  const entry = buildMatPickEntry(card);

  assert.equal(entry.card, card);
  assert.equal(entry.img, fixture.img);
  assert.equal(entry.targetEl, fixture.img);
  assert.equal(entry.container, fixture.container);
});

test('findMatPickHit: successfully matches clicks on holo shine, rotator, wrapper, and container', () => {
  const card1 = { name: 'Charmander', stage: 'Basic' };
  const fixture1 = createHoloCardFixture(card1);

  const card2 = { name: 'Pidgey', stage: 'Basic' };
  const fixture2 = createPlainCardFixture(card2);

  const entries = [
    buildMatPickEntry(card1),
    buildMatPickEntry(card2),
  ];

  // Click on Charmander's shine overlay
  assert.equal(findMatPickHit(entries, fixture1.shine), card1);
  // Click on Charmander's glare overlay
  assert.equal(findMatPickHit(entries, fixture1.glare), card1);
  // Click on Charmander's bare img
  assert.equal(findMatPickHit(entries, fixture1.img), card1);
  // Click on Charmander's holo wrapper
  assert.equal(findMatPickHit(entries, fixture1.holo), card1);
  // Click on Charmander's play container
  assert.equal(findMatPickHit(entries, fixture1.container), card1);

  // Click on Pidgey's bare img
  assert.equal(findMatPickHit(entries, fixture2.img), card2);
  // Click on Pidgey's play container
  assert.equal(findMatPickHit(entries, fixture2.container), card2);

  // Click on irrelevant element
  const outside = new MockElement('div');
  assert.equal(findMatPickHit(entries, outside), null);
});

test('findMatPickHit: resolves attached energy inside play-container to parent Pokémon', () => {
  const swinub = { name: 'Swinub', stage: 'Basic' };
  const fixture = createPlainCardFixture(swinub);

  // Attach an energy inside the play container
  const energyImg = new MockElement('img', fixture.container);
  energyImg.classList = new MockClassList(['attached-card']);

  const entries = [buildMatPickEntry(swinub)];
  assert.equal(findMatPickHit(entries, energyImg), swinub);
});

test('findMatPickHit: resolves when target directly references card property', () => {
  const swinub = { name: 'Swinub', stage: 'Basic' };
  const target = { card: swinub };
  const entries = [{ card: swinub, targetEl: null, img: null, container: null }];
  assert.equal(findMatPickHit(entries, target), swinub);
});

test('multi-document click simulation: event dispatched on iframe document reaches listeners', () => {
  const swinub = { name: 'Swinub', stage: 'Basic' };
  const fixture = createHoloCardFixture(swinub);

  const iframeDoc = new MockElement('div');
  fixture.container.ownerDocument = iframeDoc;
  fixture.holo.ownerDocument = iframeDoc;
  fixture.img.ownerDocument = iframeDoc;

  let picked = null;
  const entries = [buildMatPickEntry(swinub)];

  const onDocClick = (event) => {
    const hit = findMatPickHit(entries, event.target);
    if (hit) picked = hit;
  };

  iframeDoc.addEventListener('click', onDocClick, true);

  // Dispatch click on the holo shine inside iframe
  iframeDoc.dispatchEvent({ type: 'click', target: fixture.shine, preventDefault() {}, stopPropagation() {} });
  assert.equal(picked, swinub);

  // Remove listener
  iframeDoc.removeEventListener('click', onDocClick, true);
  picked = null;
  iframeDoc.dispatchEvent({ type: 'click', target: fixture.shine, preventDefault() {}, stopPropagation() {} });
  assert.equal(picked, null);
});

// Copies of one printing stack in the hand on a single click target, so the second copy of a stack
// can only be chosen by letting a click on a picked copy pick the next one (Peonia's hand pick).
const stackEntry = (instanceId, stackKey = null) => ({ card: { instanceId, stackKey }, stackKey });

test('buildMatPickEntry carries the candidate stackKey, null when it has none', () => {
  assert.equal(buildMatPickEntry({ instanceId: 1, stackKey: 'Fire Energy|id:a' }).stackKey, 'Fire Energy|id:a');
  assert.equal(buildMatPickEntry({ instanceId: 2 }).stackKey, null);
});

test('planMatToggle: a click on an unpicked card picks it while the pick has room', () => {
  const entries = [stackEntry(1), stackEntry(2)];
  assert.deepEqual(planMatToggle(entries, new Set(), entries[0].card, 2), { add: entries[0].card, remove: null });
  const full = new Set([entries[0].card, entries[1].card]);
  const extra = [...entries, stackEntry(3)];
  assert.deepEqual(planMatToggle(extra, full, extra[2].card, 2), { add: null, remove: null }, 'a full pick takes no more');
  assert.deepEqual(planMatToggle(entries, new Set(), { instanceId: 99 }, 2), { add: null, remove: null }, 'not a candidate');
});

test('planMatToggle: a click on a picked card un-picks it when it has no stacked copy', () => {
  const entries = [stackEntry(1), stackEntry(2)];
  const picked = new Set([entries[0].card]);
  assert.deepEqual(planMatToggle(entries, picked, entries[0].card, 2), { add: null, remove: entries[0].card });
  const sameKeyOnce = [stackEntry(1, 'A'), stackEntry(2, 'B')];
  assert.deepEqual(planMatToggle(sameKeyOnce, new Set([sameKeyOnce[0].card]), sameKeyOnce[0].card, 2), { add: null, remove: sameKeyOnce[0].card });
});

test('planMatToggle: a click on a picked stack picks its next copy until the pick is full, then un-picks', () => {
  const stack = [stackEntry(1, 'Fire Energy|id:a'), stackEntry(2, 'Fire Energy|id:a'), stackEntry(3, 'Fire Energy|id:a')];
  const picked = new Set();
  const click = () => {
    const { add, remove } = planMatToggle(stack, picked, stack[0].card, 2);
    if (remove) picked.delete(remove);
    if (add) picked.add(add);
    return [...picked].map((c) => c.instanceId);
  };
  assert.deepEqual(click(), [1], 'the first click picks the top copy');
  assert.deepEqual(click(), [1, 2], 'the second click picks the next copy, not un-picks');
  assert.deepEqual(click(), [2], 'at max, a click un-picks the clicked copy');
  assert.deepEqual(click(), [2, 1], 'and the freed room takes it again');
});

test('planMatToggle: copies of another stack are not mistaken for the clicked one', () => {
  const entries = [stackEntry(1, 'Fire Energy|id:a'), stackEntry(2, 'Water Energy|id:b')];
  const picked = new Set([entries[0].card]);
  assert.deepEqual(planMatToggle(entries, picked, entries[0].card, 3), { add: null, remove: entries[0].card });
});

test('an exact candidate (a Tool in its host container) is hit on its own card, not the host or a sibling Tool', () => {
  const container = new MockElement('div');
  container.classList = new MockClassList(['play-container']);
  const host = new MockElement('img', container);
  const toolImg = new MockElement('img', container);
  const otherToolImg = new MockElement('img', container);
  const tool = { name: 'Choice Belt', exact: true, image: toolImg };
  const other = { name: 'Rescue Board', exact: true, image: otherToolImg };

  const entries = [buildMatPickEntry(tool), buildMatPickEntry(other)];
  assert.equal(entries[0].container, null);
  assert.equal(findMatPickHit(entries, toolImg), tool);
  assert.equal(findMatPickHit(entries, otherToolImg), other);
  assert.equal(findMatPickHit(entries, host), null, 'the Pokémon holding the Tools is not a candidate');
});
