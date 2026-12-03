// The battle window's Opp Cards tab: the opponent's known cards (setup/netcode/opp-seen-cards.js)
// as a decklist, one row per card name with its count; a row with art opens the card preview.
import { installOppSeenCards, onOppSeenCardsChanged, oppSeenCards } from '../../../setup/netcode/opp-seen-cards.js';
import { seenDecklist } from '../../../setup/netcode/opp-seen-cards.mjs';
import { openFloatingCardPreview } from '../../../setup/image-logic/full-view.js';

const EMPTY_TEXT = 'Nothing yet. Every card your opponent plays or reveals shows up here, counted like a decklist.';

const textNode = (tag, className, text) => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};

function rowNode({ name, count, src }) {
  const row = document.createElement('li');
  row.className = 'opp-cards__row';
  row.append(textNode('span', 'opp-cards__count', String(count)));
  const thumb = src ? document.createElement('img') : null;
  if (thumb) {
    thumb.className = 'opp-cards__thumb';
    thumb.src = src;
    thumb.alt = '';
    thumb.loading = 'lazy';
    thumb.decoding = 'async';
    thumb.addEventListener('error', () => thumb.remove(), { once: true });
    row.append(thumb);
  }
  row.append(textNode('span', 'opp-cards__name', name));
  if (!thumb) return row;
  const preview = () => {
    if (thumb.isConnected) openFloatingCardPreview({ sourceEl: thumb, imageUrl: src });
  };
  row.classList.add('opp-cards__row--viewable');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', `${count} ${name}: view card`);
  row.addEventListener('click', preview);
  row.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    preview();
  });
  return row;
}

function render(list, totalNode) {
  const sections = seenDecklist(oppSeenCards());
  const total = sections.reduce((sum, section) => sum + section.total, 0);
  totalNode.textContent = total > 0 ? `${total} card${total === 1 ? '' : 's'}` : '';
  if (sections.length === 0) {
    list.replaceChildren(textNode('p', 'opp-cards__empty', EMPTY_TEXT));
    return;
  }
  list.replaceChildren(
    ...sections.map((section) => {
      const block = document.createElement('section');
      block.className = `opp-cards__section opp-cards__section--${section.key}`;
      block.append(textNode('h3', 'opp-cards__heading', `${section.title} (${section.total})`));
      const rows = document.createElement('ul');
      rows.className = 'opp-cards__rows';
      rows.append(...section.rows.map(rowNode));
      block.append(rows);
      return block;
    })
  );
}

export function initializeOppCardsTab() {
  const list = document.getElementById('oppCardsList');
  const totalNode = document.getElementById('oppCardsTotal');
  if (!list || !totalNode) return;
  installOppSeenCards();
  onOppSeenCardsChanged(() => render(list, totalNode));
  render(list, totalNode);
}
