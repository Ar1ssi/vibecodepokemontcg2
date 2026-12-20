import { socket, systemState } from '../../state.js';
import { readyUp } from '../../actions/general/ready.js';
import { loadDeckData } from '../deck-constructor/import.js';
import {
  getLastRenderedVersion,
  getCardRegistry,
  getAuthoritativeSideVerdicts,
  hasAuthoritativeView,
  isChoiceWaitingOnEffects,
  isZoneSwapped,
} from '../netcode/apply-view.js';
import { rulesState, ensureCardData } from '/shared/engine/rules/rules-state.mjs';
import { hashBoardSnapshot } from '/shared/engine/zones/zone-hash.mjs';
import { getCardDamage, getCardSpecialCondition } from '/shared/engine/zones/card-state.mjs';
import { resolveAttachedEnergyType } from '/shared/engine/rules/energy-effects.mjs';
import { isBoardPokemon } from '/shared/engine/zones/active-pokemon.mjs';
import { evolvedView } from '/shared/engine/pokemon-in-play.mjs';
import { isEnergy } from '/shared/engine/cards.mjs';
import { enumerateOptions } from './e2e-options.mjs';
import { cardRectOf } from './e2e-card-rect.mjs';
import { board3dActive, getBoardScene } from '../board3d/board3d.js';
import { board2dActive } from '../board2d/board2d.js';
import { viewportRectOf } from '../image-logic/card-pop.mjs';
import { instanceMapSeats } from '../netcode/dual-run-bridge.js';
import { liveZoneArray, liveZoneCount } from '../zones/live-zone-array.js';
import { e2eFixtureDeck, isE2eMode } from './e2e-mode.mjs';
import { persistRulesEnabled } from '/shared/engine/rules/rules-state.mjs';
import {
  getCardPickerSnapshot,
  pickCardPickerIndices,
} from '../image-logic/card-picker.js';
import {
  getPrizeTakeSnapshot,
  pickPrizeTakeIndices,
} from '../../actions/zones/prize-take-prompt.js';

// Server-authoritative pendingChoice modal (apply-view.js reconcilePendingChoice). Answered
// through the same picker()/pick() surface as the legacy card picker so the bot drains it.
function netcodeChoiceOptions() {
  const modal = document.getElementById('netcodeChoiceModal');
  if (!modal) return null;
  return [...modal.querySelectorAll('.choice-option-card')];
}

// Same zone set the server hashes in shared/engine/state.mjs hashState() minus
// stadium (neutral zone, not per-player) — design 002 slice 3.5 replay harness.
const HASHED_PLAYER_ZONES = [
  'deck',
  'hand',
  'prizes',
  'active',
  'bench',
  'discard',
  'lostZone',
  'board',
];

// Zones whose card data both clients can see in full (view.mjs sanitizeCards them for
// owner and opponent alike). deck/hand/prizes are owner-secret — redacted to counts or
// {instanceId} stubs for the other side (O4-A / I5) — so their contents can never hash
// equal across two clients and must stay out of any cross-client comparison.
const PUBLIC_PLAYER_ZONES = ['active', 'bench', 'discard', 'lostZone', 'board'];
// hand/prizes stay comparable by length (the stubs are 1:1 with the real cards); deck is
// not — it arrives as { count } rather than an array, so it has no length to compare.
const SECRET_PLAYER_ZONES = ['hand', 'prizes'];

function zoneSnapshot(user, zoneId) {
  const cards = liveZoneArray(user, zoneId);
  return {
    count: liveZoneCount(user, zoneId),
    names: cards.map((card) => card.name || ''),
  };
}

// Design 004 slice 1: plain-JSON read model for the playtest bot. No DOM nodes, no live
// card references — every field is a primitive or a plain object so `observe()` can cross
// the Playwright page boundary as JSON. Card stats (hp/attacks/types) only exist once
// cardStats enrichment has landed (see card-stats.js); before that they read as null/[].
function serializePokemonCard(card, attachedCards = []) {
  if (!card) return null;
  return {
    // The in-play root's server id: an attack option on a swapped side names its attacker by it.
    instanceId: card.instanceId ?? null,
    name: card.name || '',
    hp: card.hp ?? null,
    damage: getCardDamage(card),
    stage: card.stage || null,
    types: Array.isArray(card.types) ? [...card.types] : [],
    specialCondition: getCardSpecialCondition(card),
    // Tools attach the same way Energy does; resolveAttachedEnergyType would
    // report them as 'Colorless', so filter to real Energy first.
    attachedEnergy: attachedCards
      .filter(isEnergy)
      .map((energy) => resolveAttachedEnergyType(energy)),
    attacks: Array.isArray(card.attacks)
      ? card.attacks.map((attack, index) => ({
          index,
          name: attack?.name || '',
          cost: Array.isArray(attack?.cost) ? [...attack.cost] : [],
          damage: attack?.damage ?? '',
        }))
      : [],
  };
}

function serializeHandCard(card, index) {
  return {
    index,
    name: card?.name || '',
    supertype: card?.supertype || '',
    type: card?.type || '',
  };
}

// Top-level Pokémon in a play zone. Both render paths keep attachments in the
// same flat zone array as their host — the authoritative view links them by
// `attachedTo` (apply-view.js placeCardInZone), the legacy path by
// `image.relative` (isBoardPokemon) — so an unfiltered array would report
// attached Energy as benched Pokémon.
function boardPokemon(user, zoneId) {
  const cards = liveZoneArray(user, zoneId);
  // The server keeps an Evolution card attached under the Basic; read the Pokémon as its top
  // card, the way the server does (pokemon-in-play.mjs), so offered attacks match its rules.
  return hasAuthoritativeView()
    ? cards.filter((card) => card.attachedTo == null).map((root) => evolvedView(cards, root))
    : cards.filter(isBoardPokemon);
}

// The cards attached to one in-play Pokémon, from whichever link the active
// render path uses (see boardPokemon).
function attachedCardsFor(user, zoneId, card) {
  if (!card) return [];
  const cards = liveZoneArray(user, zoneId);
  if (hasAuthoritativeView()) {
    const instanceId = card.instanceId;
    return instanceId == null
      ? []
      : cards.filter((other) => other.attachedTo === instanceId);
  }
  return cards.filter((other) => other.image && other.image.relative === card.image);
}

// Design 004 slice 4: the third overlay kind (§ risk gate) — mat-picker.js's
// openMatPick highlights in-play Pokémon on the mat itself instead of opening a modal,
// styling their live `card.image` DOM node with a yellow outline and resolving on a
// document-level click on that node (see openMatPick, client/src/setup/rules/
// mat-picker.js). It keeps no exported state, so this reads the same signal the
// human eye reads (the outline) rather than touching that gameplay file, and resolves a
// pick the same way a human would (`img.click()`), never a synthetic engine call.
const MAT_PICK_OUTLINE = 'ffd23f';

// openMatPick marks every outlined node with data-mat-pick="1"; the inline outline
// is normalized by the browser (rgb(255, 210, 63)) so it can't be string-matched.
function isMatPickNode(img) {
  if (!img) return false;
  if (img.dataset?.matPick === '1') return true;
  return img.style?.outline?.includes(MAT_PICK_OUTLINE);
}

function matPickCandidates() {
  const found = [];
  const seen = new Set();
  const add = (node, name, instanceId) => {
    if (seen.has(node)) return;
    seen.add(node);
    found.push({ name: name || '', img: node, instanceId });
  };
  // Server-authoritative mat pick (mat-picker-adapter.js) outlines the apply-view
  // rendered element, which lives in the registry, not in legacy card.image.
  for (const record of getCardRegistry().values()) {
    if (isMatPickNode(record?.element)) {
      add(record.element, record.card?.name, record.instanceId);
    }
  }
  for (const user of ['self', 'opp']) {
    for (const zoneId of ['active', 'bench']) {
      for (const card of boardPokemon(user, zoneId)) {
        if (isMatPickNode(card?.image)) {
          add(card.image, card.name, card.instanceId);
        }
      }
    }
  }
  return found;
}

function serializePlayerObservation(user) {
  const bench = boardPokemon(user, 'bench').map((card) =>
    serializePokemonCard(card, attachedCardsFor(user, 'bench', card))
  );
  const active = boardPokemon(user, 'active')[0] || null;
  return {
    hand: liveZoneArray(user, 'hand').map((card, index) => serializeHandCard(card, index)),
    active: serializePokemonCard(active, attachedCardsFor(user, 'active', active)),
    bench,
    // Design 094: Distortion World swaps this side — its Bench row holds its Active Pokémon.
    zoneSwapped: isZoneSwapped(user),
    prizeCount: liveZoneArray(user, 'prizes').length,
    deckCount: liveZoneCount(user, 'deck'),
    discardCount: liveZoneArray(user, 'discard').length,
  };
}

// Card-identity bundle for moveCardBundle's authoritative dispatch gate
// (authoritative-dispatch.js buildAuthoritativeCardHints). Under server authority
// the option's handIndex addresses the SERVER view array, while moveCardBundle's legacy
// fallback indexes the local DOM zone array — passing the index alone made the gate fail
// open and the legacy body then read a different array, crashing on an undefined card.
// Omitted (undefined) in legacy mode, where the index IS the identity and the gate is
// inert anyway; the builder fails closed as a unit, so a half-resolved bundle is never
// sent.
// The retreat target's DOM node: the authoritative renderer's element (stamped with its
// instanceId, which the retreat gate reads) or the legacy card image.
const benchImageFor = (user, benchCard) => {
  if (!benchCard) return null;
  if (hasAuthoritativeView() && benchCard.instanceId != null) {
    return getCardRegistry().get(benchCard.instanceId)?.element || null;
  }
  return benchCard.image || null;
};

const idsFor = (option) => {
  if (option?.instanceId == null) return undefined;
  const ids = { moving: option.instanceId };
  if (option.targetInstanceId != null) ids.target = option.targetInstanceId;
  return ids;
};

const currentBoardMode = () => (board3dActive() ? '3d' : board2dActive() ? '2d' : 'iframe');

export function installE2eApi() {
  if (typeof window === 'undefined' || !isE2eMode()) return;
  window.__ptcg = {
    ready: true,
    systemState,
    rulesState,
    // Design 002 slice 3.5: {action, parameters, hash} per self-initiated action, hash
    // taken immediately after the action applies locally. Feeds the replay-fixture
    // recorder so the offline harness can assert hashState agreement at every step,
    // not just at the end of the recorded trace.
    stepLog: [],
    // Design 002/003 slice 3.12 flip-gate harness: count of 'cmdRejected' events this
    // client has received, and the most recent 'rules-game-ended' detail (server's
    // authoritative gameEnded).
    cmdRejectedCount: 0,
    lastCmdRejected: null,
    cmdLog: [],
    cmdRejections: [],
    gameEndedInfo: null,
    // Design 004 slice 1: plain-JSON read model the playtest bot decides moves from.
    observe() {
      return {
        turnPlayer: rulesState.turnPlayer,
        turnNumber: rulesState.turnNumber,
        phase: rulesState.phase,
        fromServer: hasAuthoritativeView(),
        self: serializePlayerObservation('self'),
        opp: serializePlayerObservation('opp'),
        stadium: liveZoneArray('self', 'stadium')[0]?.name || null,
        pickerOpen: !!document.querySelector('.card-picker-overlay'),
      };
    },
    // Design 004 slice 2: every action this client may legally take right now,
    // as tagged options (see e2e-options.mjs). Async — evolution legality is.
    // Returns [] when it isn't this client's move.
    async options(user = 'self') {
      const active = boardPokemon(user, 'active')[0] || null;
      return enumerateOptions({
        user,
        hand: liveZoneArray(user, 'hand'),
        active,
        bench: boardPokemon(user, 'bench'),
        activeZoneCards: liveZoneArray(user, 'active'),
        attachedCardsOf: (card) =>
          attachedCardsFor(user, card === active ? 'active' : 'bench', card),
        prizeCounts: {
          self: liveZoneArray(user, 'prizes').length,
          opponent: liveZoneArray(user === 'self' ? 'opp' : 'self', 'prizes').length,
        },
        stadiumName: liveZoneArray('self', 'stadium')[0]?.name || null,
        deckList: user === 'self' ? systemState.ownDeckCards || [] : [],
        zoneSwapped: isZoneSwapped(user),
        verdicts: getAuthoritativeSideVerdicts(user),
        deckCount: liveZoneArray(user, 'deck').length,
        discard: liveZoneArray(user, 'discard'),
      });
    },
    // Design 004 slice 3: drives a single option (as returned by options()) through the
    // real client action path — never throws, always resolves to { ok, error }. Every
    // branch below reuses the exact call the live UI makes for that move (see design 004
    // § slice 3): playBasic/attach/evolve/playTrainer all go through moveCardBundle with
    // action 'move' — despite the name, every UI call site (drag.js, click-events.js)
    // passes the literal string 'move' regardless of whether the
    // move is a plain play, an attach, or an evolution; move-card.js itself classifies
    // attach vs. evolve from whether `targetIndex` resolves to an existing card in the
    // destination zone, not from the action string. Playing a Trainer is hand → 'board'
    // (move-card.js redirects Stadiums to 'stadium' and dispatches Supporter/Item effects
    // itself once the card lands there — see rules-bridge.js's 'board' zone watcher).
    // `option.user` ('self' default, or 'opp' in a solo room — design 074 D7) is the side
    // acting; every branch goes through the same emitters, which name that side's seat.
    async act(option) {
      try {
        const kind = option?.kind;
        const user = option?.user === 'opp' ? 'opp' : 'self';
        if (kind === 'playBasic') {
          const { moveCardBundle } = await import(
            '../../actions/move-card-bundle/move-card-bundle.js'
          );
          const ok = await moveCardBundle(
            user, user, 'hand', option.targetZone, option.handIndex, false, 'move', true,
            undefined, idsFor(option)
          );
          return { ok: ok !== false };
        }
        if (kind === 'attach' || kind === 'evolve') {
          const { moveCardBundle } = await import(
            '../../actions/move-card-bundle/move-card-bundle.js'
          );
          const ok = await moveCardBundle(
            user, user, 'hand', option.targetZone, option.handIndex,
            option.targetIndex, 'move', true, undefined, idsFor(option)
          );
          return { ok: ok !== false };
        }
        if (kind === 'playTrainer') {
          const { moveCardBundle } = await import(
            '../../actions/move-card-bundle/move-card-bundle.js'
          );
          const ok = await moveCardBundle(
            user, user, 'hand', 'board', option.handIndex, false, 'move', true,
            undefined, idsFor(option)
          );
          return { ok: ok !== false };
        }
        if (kind === 'ability') {
          const { useAbility } = await import('../../actions/counters/use-ability.js');
          const authId = idsFor(option)?.[0] ?? option.instanceId ?? null;
          const ok = await useAbility(
            user,
            user,
            option.zone,
            option.index,
            true,
            undefined,
            authId
          );
          return { ok: ok !== false };
        }
        if (kind === 'attack' && option.attackerInstanceId != null) {
          // Design 094: on a swapped side the option names which Active Pokémon attacks.
          const { attackWith } = await import('../../actions/chat-buttons/chat-buttons.js');
          const ok = await attackWith(user, option.attackIndex, { attackerInstanceId: option.attackerInstanceId });
          return { ok: ok !== false };
        }
        if (kind === 'attack') {
          const { attack: attackAction } = await import(
            '../../actions/chat-buttons/chat-buttons.js'
          );
          const ok = await attackAction(user, true, option.attackIndex);
          return { ok: ok !== false };
        }
        if (kind === 'retreat' && option.ownActiveId != null) {
          const { retreatWith } = await import('../../actions/chat-buttons/chat-buttons.js');
          const focus = { ownActiveId: option.ownActiveId };
          if (option.benchInstanceId != null) focus.benchInstanceId = option.benchInstanceId;
          const ok = await retreatWith(user, focus);
          return { ok: ok !== false };
        }
        if (kind === 'retreat') {
          const benchCard = boardPokemon(user, 'bench')[option.benchIndex] || null;
          const { retreat: retreatAction } = await import(
            '../../actions/chat-buttons/chat-buttons.js'
          );
          const ok = await retreatAction(user, true, benchImageFor(user, benchCard));
          return { ok: ok !== false };
        }
        if (kind === 'pass') {
          const { pass: passAction } = await import(
            '../../actions/chat-buttons/chat-buttons.js'
          );
          const ok = await passAction(user, true);
          return { ok: ok !== false };
        }
        return { ok: false, error: `unknown option kind: ${kind}` };
      } catch (err) {
        return { ok: false, error: String(err?.stack || err?.message || err) };
      }
    },
    // Design 004 slice 4: reports whichever modal the legacy rules path is currently
    // blocked on, so the bot can answer it instead of wedging. Only one of these is ever
    // open at a time in practice; card-picker is checked first since it is the highest-
    // volume case (every search/discard Trainer effect).
    picker() {
      const netcodeChoice = netcodeChoiceOptions();
      if (netcodeChoice) {
        return {
          type: 'cardPicker',
          open: true,
          source: 'netcodeChoice',
          min: Number(document.getElementById('netcodeChoiceModal')?.dataset.min) || 0,
          candidates: netcodeChoice.map((el, index) => ({
            index,
            name: el.querySelector('img')?.alt || '',
          })),
        };
      }
      const prizeTake = getPrizeTakeSnapshot();
      if (prizeTake) return { type: 'cardPicker', open: true, source: 'prizeTake', ...prizeTake };
      const cardPicker = getCardPickerSnapshot();
      if (cardPicker) return { type: 'cardPicker', open: true, ...cardPicker };
      const matCandidates = matPickCandidates();
      if (matCandidates.length) {
        return {
          type: 'matPick',
          open: true,
          title: document.querySelector('.mat-pick-banner span')?.textContent || '',
          candidates: matCandidates.map((c, index) => ({ index, name: c.name })),
        };
      }
      if (document.getElementById('rulesCoinCallOverlay')) {
        return { type: 'coinCall', open: true };
      }
      // A pending choice whose picker opens once the effects that brought it have played.
      return isChoiceWaitingOnEffects() ? { open: false, awaitingEffects: true } : { open: false };
    },
    // Design 004 slice 4: resolves whichever modal picker() reported. `face` answers
    // coinCall (see callCoin); `indices` answers cardPicker/matPick — matPick
    // only ever resolves its first index since openMatPick takes one click and closes.
    pick(indices = [], face = 'heads') {
      const netcodeChoice = netcodeChoiceOptions();
      if (netcodeChoice) {
        for (const index of indices) netcodeChoice[index]?.click();
        const confirm = document.getElementById('choiceConfirmBtn');
        if (!confirm || confirm.disabled) return false;
        confirm.click();
        return true;
      }
      if (getPrizeTakeSnapshot()) return pickPrizeTakeIndices(indices);
      const cardPicker = getCardPickerSnapshot();
      if (cardPicker) return pickCardPickerIndices(indices);
      const matCandidates = matPickCandidates();
      if (matCandidates.length) {
        const target = matCandidates[indices[0] ?? 0];
        if (!target) return false;
        target.img.click();
        return true;
      }
      if (document.getElementById('rulesCoinCallOverlay')) {
        return this.callCoin(face);
      }
      return false;
    },
    // True when this client is being driven by the server's view rather than the legacy
    // local engine. The runner uses it to skip the legacy-only coin-call ritual: under
    // server authority setup (deal, prizes, first player) is done server-side and no
    // #rulesCoinCallOverlay is ever shown.
    isAuthoritative() {
      return hasAuthoritativeView();
    },
    // Version of the last authoritative view this client applied. The runner waits for
    // this to advance after each action: under server authority the client's options are
    // computed from the LAST view, so acting again before the next one arrives means
    // choosing against a stale board — which the server then rejects (the reproducible
    // case was a second retreat in one turn, chosen before the view carrying
    // retreatedThisTurn landed). 0 in legacy mode, where there is no view to wait for.
    viewVersion() {
      return getLastRenderedVersion();
    },
    turnState() {
      return {
        turnPlayer: rulesState.turnPlayer,
        turnNumber: rulesState.turnNumber,
        phase: rulesState.phase,
        // False until the first server view lands: until then turnPlayer is still the
        // local coin flip's guess, not the server's answer, and acting on it earns an
        // "It's not your turn." rejection.
        fromServer: hasAuthoritativeView(),
      };
    },
    async attack(attackIndex = 0, user = 'self') {
      const { attack: attackAction } = await import(
        '../../actions/chat-buttons/chat-buttons.js'
      );
      return attackAction(user, true, attackIndex);
    },
    // A bench Pokémon of `user` takes the Active Spot (index into that side's bench).
    async retreat(benchIndex = 0, user = 'self') {
      const benchCard = boardPokemon(user, 'bench')[benchIndex] || null;
      const { retreat: retreatAction } = await import(
        '../../actions/chat-buttons/chat-buttons.js'
      );
      return retreatAction(user, true, benchImageFor(user, benchCard));
    },
    // Pulls the authoritative view on demand. Views are otherwise only pushed in response
    // to a command, so before either player has acted the client has no server-derived
    // state at all — including whose turn it is (I27).
    async requestView() {
      const { emitRequestView } = await import('../netcode/cmd-emitter.js');
      return emitRequestView({ socket, roomId: systemState.roomId });
    },
    async passTurn() {
      const { pass: passAction } = await import(
        '../../actions/chat-buttons/chat-buttons.js'
      );
      return passAction('self', true);
    },
    // Design 074 D7: the Solo tab's solo room, joined the way a player does. Like joinRoom it
    // returns at once; wait for counters().twoPlayer (or soloSeat().solo) to turn true.
    joinSolo(username = 'E2E-Solo') {
      const nameInput = document.getElementById('nameInput');
      if (nameInput) nameInput.value = username;
      document.getElementById('p1Button')?.click();
    },
    soloSeat() {
      return { solo: Boolean(systemState.solo), nearSeat: systemState.nearSeat };
    },
    // Seats whose server instance map has arrived — one per deck the server has loaded.
    instanceMapSeats() {
      return instanceMapSeats();
    },
    joinRoom(roomId, username) {
      const nameInput = document.getElementById('nameInput');
      const roomInput = document.getElementById('roomIdInput');
      if (nameInput) nameInput.value = username;
      if (roomInput) roomInput.value = roomId;
      document.getElementById('joinRoomButton')?.click();
    },
    // Design 069: clicks a public room's Join or Watch button, as a player would.
    joinPublicRoom(roomId, username, { spectate = false } = {}) {
      const nameInput = document.getElementById('nameInput');
      if (nameInput) nameInput.value = username;
      const button = document.querySelector(
        `#publicRoomList [data-room-id="${CSS.escape(roomId)}"] .public-room-${spectate ? 'watch' : 'join'}`
      );
      if (!button) return false;
      button.click();
      return true;
    },
    publicRoomText(roomId) {
      return (
        document.querySelector(`#publicRoomList [data-room-id="${CSS.escape(roomId)}"]`)
          ?.textContent ?? null
      );
    },
    // `user` 'opp' loads the far deck (a solo room's far seat, or the solo alt deck).
    loadFixtureDeck(prefix = 'E2E', user = 'self') {
      loadDeckData(user === 'opp' ? 'opp' : 'self', e2eFixtureDeck(prefix));
    },
    // Debug mode: turns off every legality gate canPerformAction checks (turn
    // order, once-per-turn limits, evolve/attack/retreat restrictions, phase
    // locks — see rules-state.mjs canPerformAction's `if (!rulesState.enabled)
    // return { allowed: true }` short-circuit) so a tester or bot can force
    // any card into play to test its behavior in isolation. Safe to flip
    // mid-2P-game: rules-bridge.js's forceRulesEnabledForMultiplayer, which
    // would otherwise snap this back to `true` on room join, exempts the e2e
    // bridge (multiplayerLocksRulesEnabled). loadDeckList/loadFixtureDeck
    // already accept any card list of any size — there is no separate
    // minimum-deck-size check to bypass.
    debugMode(enabled = true) {
      rulesState.enabled = !enabled;
      persistRulesEnabled();
      return !rulesState.enabled;
    },
    // Design 004 slice 6: loads an arbitrary deck (the same 7-field row shape
    // e2eFixtureDeck produces — [quantity, name, type, imageURL, number, set, tcgId]) for
    // the playtest runner's `--deck` option, instead of the built-in all-Basic fixture.
    // `format` ('tcg' | 'build-battle', design 051) defaults to Standard.
    loadDeckList(deckRows, format, user = 'self') {
      loadDeckData(user === 'opp' ? 'opp' : 'self', deckRows, format);
    },
    // Pre-warms this page's TCGdex enrichment cache for a real (non-fixture) deck's
    // unique cards, one at a time, before the deck is even built. build-deck.js's own
    // warm-up (called from loadDeckList) still runs on every card instance, but a real
    // deck repeats names many times over (e.g. 4x N) and its concurrent-batch fetches
    // are the first thing to race the game's own setup steps; calling this first lets
    // every duplicate resolve from the in-memory cache instead of hitting the network
    // again, and going one at a time (rather than build-deck.js's already-throttled
    // batch of 6) is the gentlest possible pace against TCGdex's flakier search
    // endpoint. Resolves once every unique card has been attempted (success or not —
    // a card that failed here just retries during the real per-instance warm-up).
    async warmDeckCache(deckRows) {
      const seen = new Set();
      for (const [, name, type, , number, set] of deckRows) {
        const key = `${name}|${type}|${number}|${set}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (isEnergy({ name, type })) continue;
        try {
          await ensureCardData({ name, type, number, set });
        } catch {
          /* best-effort warm; the real per-instance pass during loadDeckList retries */
        }
      }
      return true;
    },
    // Design 004 slice 6: resolves once build-deck.js's bulk ensureCardData() pass has
    // settled, so the runner can hold off the first turn until hp/attacks/stage/subtypes
    // are real. Resolves `false` (never rejects, never hangs) when enrichment failed or
    // no deck has been built — a caller must still bound its own wait, since the
    // underlying fetches are network-bound.
    async cardDataReady() {
      try {
        return (await systemState.cardDataReady) ?? false;
      } catch {
        return false;
      }
    },
    // A solo room's player sets up both seats (design 074 D7).
    async readyUp() {
      if (!systemState.solo) return readyUp('self');
      const near = readyUp('self');
      await readyUp('opp');
      return near;
    },
    async playFromHand(index = 0, dest = 'active', user = 'self') {
      const { moveCardBundle } = await import(
        '../../actions/move-card-bundle/move-card-bundle.js'
      );
      const side = user === 'opp' ? 'opp' : 'self';
      const card = liveZoneArray(side, 'hand')[index];
      const ids = hasAuthoritativeView() && card?.instanceId != null
        ? { moving: card.instanceId }
        : undefined;
      return moveCardBundle(side, side, 'hand', dest, index, false, 'move', true, undefined, ids);
    },
    nudgeCoinSetup() {
      if (!systemState.opponentSocketId && socket?.id) {
        socket.emit('rulesEvent', {
          type: 'peerSocketId',
          data: { socketId: socket.id },
        });
      }
      document.dispatchEvent(new CustomEvent('both-players-ready'));
      return {
        opponentSocketId: systemState.opponentSocketId || null,
        overlay: !!document.getElementById('rulesCoinCallOverlay'),
      };
    },
    callCoin(face = 'heads') {
      const btn = document.querySelector(
        `#rulesCoinCallOverlay button[data-coin-call="${face}"]`
      );
      if (btn) btn.click();
      return !!btn;
    },
    zone(user, zoneId) {
      return zoneSnapshot(user, zoneId);
    },
    // Design 074 F1: which board draws the cards, so a harness picks where to read geometry.
    boardMode: currentBoardMode,
    // Design 074 F1: a card's rect in top-page viewport px by instance id, or null when the board
    // does not show it. 3D: the scene's projected rect. Iframe: the registry <img>, mapped out of
    // its iframe (flip included) by viewportRectOf.
    cardRect(instanceId) {
      const mode = currentBoardMode();
      const element = mode === '3d' ? null : getCardRegistry().get(Number(instanceId))?.element;
      return cardRectOf({
        mode,
        sceneRect: mode === '3d' ? getBoardScene()?.rects()[instanceId] : null,
        elementRect: element && (() => viewportRectOf(element)),
      });
    },
    // Design 002 slice 3.5: same hashBoardSnapshot the server uses in hashState(), fed
    // this client's own live zone arrays, so a recorded trace can assert the replayed
    // GameRoom agrees with what this client actually held at each step. Must include the
    // 'stadium' key with the exact same shape hashState() builds
    // ({ ...player.zones, stadium: state.stadium ? [state.stadium] : [] }) — omitting it
    // (or naming it differently) makes the two hashes incomparable strings even when the
    // card data is identical, since hashBoardSnapshot joins over sorted zone keys.
    boardHash(user) {
      const zones = { stadium: liveZoneArray(user, 'stadium') };
      for (const zoneId of HASHED_PLAYER_ZONES) {
        zones[zoneId] = liveZoneArray(user, zoneId);
      }
      return hashBoardSnapshot(zones);
    },
    // Design 002 slice 3.12 flip gate: the cross-client invariant. Both clients must
    // agree on every publicly-visible zone — one side's 'self' must equal the other
    // side's 'opp'. Owner-secret zones are excluded (see PUBLIC_PLAYER_ZONES) and
    // checked by count instead, via secretZoneCounts below.
    publicBoardHash(user) {
      const zones = { stadium: liveZoneArray(user, 'stadium') };
      for (const zoneId of PUBLIC_PLAYER_ZONES) {
        zones[zoneId] = liveZoneArray(user, zoneId);
      }
      return hashBoardSnapshot(zones);
    },
    secretZoneCounts(user) {
      const counts = {};
      for (const zoneId of SECRET_PLAYER_ZONES) {
        counts[zoneId] = liveZoneCount(user, zoneId);
      }
      return counts;
    },
    publicZones(user) {
      const out = {};
      for (const zoneId of [...PUBLIC_PLAYER_ZONES, 'stadium']) {
        out[zoneId] = liveZoneArray(user, zoneId).map((card) => ({
          name: card.name || '',
          damage: card.damage || 0,
          hp: card.hp ?? null,
        }));
      }
      return out;
    },
    // Raw self-initiated action log ({action, parameters} pairs), same shape
    // translateActionToCmd expects — design 002 slice 3.5 recorder reads this directly.
    selfActionLog() {
      return systemState.selfActionData.map((a) => ({
        action: a.action,
        parameters: a.parameters,
      }));
    },
    lastRulesEvent: null,
    noteRulesEvent(type, data) {
      this.lastRulesEvent = { type, ...(data || {}) };
    },
    counters() {
      return {
        self: systemState.selfCounter,
        opp: systemState.oppCounter,
        twoPlayer: systemState.isTwoPlayer,
        turnPlayer: rulesState.turnPlayer,
      };
    },
  };

  // I33: every client action signals "refused" only by appendMessage'ing a ⛔ line and
  // returning undefined, and act()'s `ok: ok !== false` reads undefined as success. A pass
  // the rules gate rejected was therefore indistinguishable from one that ended the turn,
  // and the bot re-picked it until the turn budget ran out — reported as a wedge that said
  // nothing about why. Wrap act() once, here, rather than threading a return value through
  // every client action: watch the chat this client actually writes to (2P uses #p2Chatbox,
  // solo uses #chatbox) and report any ⛔ the action produced.
  const activeChatEl = () =>
    document.getElementById(
      systemState.isTwoPlayer && !systemState.solo ? 'p2Chatbox' : 'chatbox'
    );
  // Exposed so failure dumps read the chat this client actually writes to. A dump that
  // silently read the wrong element (#chatbox in a 2P game) reported an empty log and hid
  // the ⛔ that explained the failure.
  window.__ptcg.chatTail = (count = 12) =>
    [...(activeChatEl()?.children || [])].slice(-count).map((n) => n.textContent || '');
  const rawAct = window.__ptcg.act.bind(window.__ptcg);
  window.__ptcg.act = async (option) => {
    const before = activeChatEl()?.childElementCount ?? 0;
    const result = await rawAct(option);
    if (result && result.ok === false) return result;
    const chat = activeChatEl();
    if (!chat) return result;
    const refusal = [...chat.children]
      .slice(before)
      .map((node) => node.textContent || '')
      .find((text) => text.includes('⛔'));
    return refusal ? { ok: false, error: refusal.trim(), blocked: true } : result;
  };

  document.addEventListener('action-processed', (evt) => {
    const { action, user } = evt.detail || {};
    if (user !== 'self') return;
    const last = systemState.selfActionData[systemState.selfActionData.length - 1];
    if (!last || last.action !== action) return;
    window.__ptcg.stepLog.push({
      action: last.action,
      parameters: last.parameters,
      hash: window.__ptcg.boardHash('self'),
    });
  });

  document.addEventListener('rules-game-ended', (evt) => {
    window.__ptcg.gameEndedInfo = evt.detail || {};
  });

  // Every 'cmd' this client emits, keyed by clientSeq, so a rejection can name the
  // command that caused it — the flip-gate harness has no other way to see the wire.
  const sentCommands = new Map();
  if (socket && typeof socket.emit === 'function') {
    const rawEmit = socket.emit.bind(socket);
    socket.emit = (event, ...args) => {
      if (event === 'cmd' && args[0]?.clientSeq != null) {
        // `seat` only on a solo room's commands (design 074 D7).
        const { clientSeq, type, payload, seat } = args[0];
        const entry = { clientSeq, type, payload, ...(seat ? { seat } : {}) };
        sentCommands.set(clientSeq, entry);
        window.__ptcg.cmdLog.push(entry);
      }
      return rawEmit(event, ...args);
    };
  }

  socket?.on('cmdRejected', (data) => {
    window.__ptcg.cmdRejectedCount += 1;
    const sent = sentCommands.get(data?.clientSeq) || null;
    const entry = { ...(data || {}), command: sent };
    window.__ptcg.lastCmdRejected = entry;
    window.__ptcg.cmdRejections.push(entry);
  });
}
