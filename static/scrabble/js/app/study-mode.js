// Word study drills (mixed into ScrabbleApp). Offline: uses the dictionary and the local game archive.

import {
  loadStudy,
  buildCards,
  pickSession,
  dueCount,
  recordAnswer,
  checkAnagram,
} from '../study.js';
import { getDictionary } from '../dictionary.js';
import { getPreferredLexicon, lexiconLabel } from '../lexicons.js';
import { listArchivedGames } from '../archive.js';
import { fetchDefinition } from '../definitions.js';
import { h } from './util.js';

function tiles(letters, extraClass = '') {
  return h('div', `study-tiles ${extraClass}`, ...[...letters].map((ch) => h('span', 'study-tile', ch === '_' ? '?' : ch)));
}

function shuffledLetters(letters) {
  const arr = [...letters];
  const hasMultiple = new Set(arr).size > 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    if (!hasMultiple || arr.join('') !== letters) break;
  }
  return arr.join('');
}

function shuffleIconSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, v);
  for (const [tag, attrs] of [
    ['polyline', { points: '16 3 21 3 21 8' }],
    ['line', { x1: '4', y1: '20', x2: '21', y2: '3' }],
    ['polyline', { points: '21 16 21 21 16 21' }],
    ['line', { x1: '15', y1: '15', x2: '21', y2: '21' }],
    ['line', { x1: '4', y1: '4', x2: '9', y2: '9' }],
  ]) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.appendChild(el);
  }
  return svg;
}

export class StudyMode {
  async _studyCards() {
    const lexicon = getPreferredLexicon();
    const dictionary = await getDictionary(lexicon);
    const archive = await listArchivedGames(100).catch(() => []);
    const study = loadStudy();
    return { lexicon, dictionary, study, cards: buildCards({ dictionary, archive, rejected: study.rejected, lexicon }) };
  }

  async _renderStudyCard() {
    if (!this.studyBtn) return;
    try {
      const { cards, study } = await this._studyCards();
      const due = dueCount(cards, study);
      const mine = cards.filter((c) => c.source === 'mine' && !study.cards[c.id]).length;
      // Badge only when something is waiting: cards due, or new ones from your own games
      this.studySub.textContent = due ? String(due) : '';
      this.studySub.classList.toggle('dot', !due && mine > 0);
      this.studyBtn.title = due ? `${due} cards due` : mine ? `${mine} new cards from your games` : 'Two- and three-letter words';
      this.studyBtn.classList.remove('hidden');
    } catch {
      this.studyBtn.classList.add('hidden');
    }
  }

  async _openStudy() {
    const reqId = (this._studyReqId = (this._studyReqId || 0) + 1);
    let data;
    try {
      data = await this._studyCards();
    } catch {
      if (this._studyReqId !== reqId) return;
      this.showToast('Dictionary unavailable');
      return;
    }
    if (this._studyReqId !== reqId || this.roomId || this.localKind) return;
    const session = pickSession(data.cards, data.study);
    if (!session.length) {
      this.showToast('Nothing to study right now');
      return;
    }
    this.studySession = { ...data, session, index: 0, correct: 0, answered: false };
    this.studyModal.classList.remove('hidden');
    this._renderStudyCardView();
  }

  _closeStudy() {
    this._studyReqId = (this._studyReqId || 0) + 1;
    this.studyModal.classList.add('hidden');
    this.studySession = null;
    this._renderStudyCard();
  }

  _renderStudyCardView() {
    const s = this.studySession;
    if (!s) return;
    if (s.index >= s.session.length) {
      this.studyBody.replaceChildren(
        h('div', 'study-progress', `${lexiconLabel(s.lexicon)} · done`),
        h('div', 'study-result', h('strong', '', `${s.correct}/${s.session.length}`), ' correct'),
        h('div', 'modal-icon-row',
          this._studyButton('Another round', 'btn-secondary', () => this._openStudy()),
          this._studyButton('Done', 'btn-primary', () => this._closeStudy())));
      return;
    }
    const card = s.session[s.index];
    const progress = h('div', 'study-progress', `${lexiconLabel(s.lexicon)} · ${s.index + 1}/${s.session.length}`);
    const feedback = h('div', 'study-feedback');
    if (card.kind === 'valid') {
      const yes = this._studyButton('Word', 'btn-secondary', () => this._answerStudy(card.answer === true, feedback, [yes, no]));
      const no = this._studyButton('Not a word', 'btn-secondary', () => this._answerStudy(card.answer === false, feedback, [yes, no]));
      this.studyBody.replaceChildren(progress, h('div', 'study-prompt', 'Is this a word?'), tiles(card.word),
        h('div', 'modal-icon-row', yes, no), feedback);
    } else {
      let shownRack = card.rack;
      const tilesEl = tiles(shownRack);
      const shuffleBtn = h('button', 'study-shuffle-btn', shuffleIconSvg());
      shuffleBtn.type = 'button';
      shuffleBtn.setAttribute('aria-label', 'Shuffle letters');
      shuffleBtn.title = 'Shuffle letters';
      // Keep the mobile keyboard open when tapping Shuffle
      shuffleBtn.addEventListener('pointerdown', (e) => e.preventDefault());
      shuffleBtn.addEventListener('click', () => {
        shownRack = shuffledLetters(shownRack);
        tilesEl.replaceChildren(...[...shownRack].map((ch) => h('span', 'study-tile shuffle-pop', ch === '_' ? '?' : ch)));
        this.sound?.play('select');
      });
      const rackRow = h('div', 'study-rack-row', shuffleBtn, tilesEl);

      const input = h('input', 'text-input study-input');
      Object.assign(input, { type: 'text', maxLength: 7, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, placeholder: 'Your word' });
      const check = this._studyButton('Check', 'btn-primary', () => {
        const guess = input.value.trim().toUpperCase();
        if (!guess) {
          input.focus();
          return;
        }
        const right = checkAnagram(card.rack, guess, s.dictionary);
        this._answerStudy(right, feedback, [check, giveUp], right ? guess : card.answer);
      });
      const giveUp = this._studyButton('Show', 'btn-secondary', () => this._answerStudy(false, feedback, [check, giveUp], card.answer));
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') check.click(); });
      this.studyBody.replaceChildren(progress, h('div', 'study-prompt', 'You missed a bingo here. Find it:'),
        rackRow, input, h('div', 'modal-icon-row', giveUp, check), feedback);
      setTimeout(() => input.focus(), 50);
    }
  }

  _answerStudy(correct, feedback, buttons, shownWord = null) {
    const s = this.studySession;
    if (!s || s.answered) return;
    s.answered = true;
    const card = s.session[s.index];
    recordAnswer(card.id, correct);
    if (correct) s.correct++;
    for (const b of buttons) b.disabled = true;
    const word = shownWord || card.word;
    const verdict = card.kind === 'valid'
      ? `${card.word} is ${card.answer ? '' : 'not '}a word`
      : `${word}`;
    const def = h('div', 'study-def');
    feedback.replaceChildren(
      h('div', correct ? 'study-right' : 'study-wrong', correct ? '✓ ' : '✗ ', verdict),
      def,
      this._studyButton('Next', 'btn-primary', () => {
        s.index++;
        s.answered = false;
        this._renderStudyCardView();
      }));
    if ((card.kind === 'anagram' || card.answer) && navigator.onLine) {
      fetchDefinition(word).then((res) => {
        const first = res?.meanings?.[0];
        if (first && this.studySession === s) def.textContent = `${first.pos ? `${first.pos}: ` : ''}${first.defs[0]}`;
      }).catch(() => {});
    }
  }

  _studyButton(label, cls, onClick) {
    const b = h('button', `btn ${cls}`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }
}
