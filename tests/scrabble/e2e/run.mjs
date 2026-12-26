// End-to-end checks for Scrabble in real browsers (Playwright). Manual run, not part of `node --test`.
//
//   node tests/scrabble/e2e/run.mjs [BASE] [WORKER]
//     BASE    site URL, default http://localhost:8099/scrabble/  (python3 -m http.server 8099 in static/)
//     WORKER  worker origin for localhost runs, default http://127.0.0.1:8787  (wrangler dev --port 8787)
//             pass "prod" to use the production worker baked into the client.
//   PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs if `playwright` isn't resolvable from here.
//   TIMER=1 also runs the move-timer section; start wrangler dev with --var DEV_HOUR_MS:1000 for it.
//   SHOTS=/some/dir saves screenshots.
//
// Do NOT run against production: online sections A-C play real games, which land on the live global
// leaderboard. Use wrangler dev + a local static server.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.argv[2] || 'http://localhost:8099/scrabble/';
const WORKER = process.argv[3] || 'http://127.0.0.1:8787';
const browser = await chromium.launch();
const results = [];
const ok = (name, cond, extra = '') => { results.push(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`); };
const errors = [];
async function ctx() {
  const c = await browser.newContext();
  if (WORKER !== 'prod') await c.addInitScript((w) => localStorage.setItem('scrabble_worker_origin', w), WORKER);
  // Online rooms (v57+) only give each client its own redacted view; local games keep the full state.
  // __st() returns the full state when this client has it, else a state-shaped object built from the view.
  await c.addInitScript(() => {
    window.__st = () => {
      const a = window.__scrabbleApp;
      if (!a) return null;
      if (a.canonicalState) return a.canonicalState;
      const v = a.view;
      if (!v) return null;
      const players = v.players.map((pl, i) => ({ ...pl, rack: i === v.myIndex ? v.myRack : (pl.rack || []) }));
      return { ...v, players, bag: new Array(v.bagCount || 0).fill(null) };
    };
  });
  const p = await c.newPage();
  p.on('pageerror', (e) => errors.push(String(e)));
  p.on('dialog', (d) => { errors.push('DIALOG ' + d.message()); d.dismiss(); });
  await p.goto(BASE);
  await p.waitForFunction(() => window.__scrabbleApp);
  return { c, p };
}
const app = (p, fn, arg) => p.evaluate(fn, arg);
// Wait until the word list for new games (the player's preferred lexicon) is loaded
const waitDict = (p) => p.waitForFunction(async () => {
  const { dictionaryFor } = await import('./js/dictionary.js');
  const { getPreferredLexicon } = await import('./js/lexicons.js');
  return dictionaryFor(getPreferredLexicon()).isLoaded();
}, null, { timeout: 15000 });
// Play the AI's chosen move for whoever's turn it is on this page (falls back to pass)
const playTurn = (p) => p.evaluate(async () => {
  const a = window.__scrabbleApp;
  const { chooseAiAction } = await import('./js/ai.js');
  const { getDictionary } = await import('./js/dictionary.js');
  const { lexiconOf } = await import('./js/lexicons.js');
  const st = window.__st();
  const dict = await getDictionary(lexiconOf(st));
  const act = chooseAiAction(st, st.turn, dict, 'medium');
  const res = act.type === 'play'
    ? a._applyLocalAction('ACTION_PLAY', { placements: act.placements })
    : a._applyLocalAction('ACTION_PASS', {});
  if (!res?.ok) throw new Error(`move rejected: ${res?.error}`);
  return { ok: res.ok, type: act.type, seq: window.__st().seq };
});
const seq = (p) => app(p, () => window.__scrabbleApp.view?.seq ?? -1);

try {
  // ---------- A. Online: host creates, guest joins, moves sync ----------
  const H = await ctx(), G = await ctx();
  await waitDict(H.p); await waitDict(G.p);
  await H.p.fill('#player-name-input', 'Ann');
  await H.p.click('#create-room-btn');
  await H.p.waitForFunction(() => window.__scrabbleApp.roomId && !window.__scrabbleApp.outbox, null, { timeout: 10000 });
  const roomId = await app(H.p, () => window.__scrabbleApp.roomId);
  ok('A1 room created on server (outbox flushed)', true, roomId);
  await G.p.goto(BASE + '#room=' + roomId); await G.p.reload(); await G.p.waitForFunction(() => window.__scrabbleApp);
  await waitDict(G.p);
  await G.p.fill('#guest-name-input', 'Bob');
  await G.p.click('#confirm-join-btn');
  await H.p.waitForFunction(() => window.__st()?.guestJoined === true, null, { timeout: 10000 });
  ok('A2 guest joined, host sees it', true, await app(H.p, () => window.__st().players[1].name));
  for (let i = 0; i < 3; i++) {
    const turn = await app(H.p, () => window.__st().turn);
    const mover = turn === 0 ? H.p : G.p, other = turn === 0 ? G.p : H.p;
    const r = await playTurn(mover);
    await other.waitForFunction((s) => window.__scrabbleApp.view?.seq === s, r.seq, { timeout: 10000 });
    await mover.waitForFunction(() => !window.__scrabbleApp.outbox, null, { timeout: 10000 });
  }
  ok('A3 three moves synced both ways', (await seq(H.p)) === (await seq(G.p)), `seq=${await seq(H.p)}`);

  // ---------- B. Offline move, reconnect, delivered ----------
  let turn = await app(H.p, () => window.__st().turn);
  let mover = turn === 0 ? H : G, other = turn === 0 ? G : H;
  await mover.c.setOffline(true);
  await mover.p.waitForTimeout(500);
  const rB = await playTurn(mover.p);
  const queued = await app(mover.p, () => window.__scrabbleApp.outbox?.actions.length);
  const savedOutbox = await app(mover.p, () => Object.values(JSON.parse(localStorage.getItem('zach_scrabble_games_v1')).games).find((g) => g.roomId === window.__scrabbleApp.roomId).outbox?.actions.length);
  ok('B1 offline move applied locally + queued + persisted', rB.ok && queued === 1 && savedOutbox === 1);
  await mover.c.setOffline(false);
  await other.p.waitForFunction((s) => window.__scrabbleApp.view?.seq === s, rB.seq, { timeout: 20000 });
  ok('B2 offline move delivered after reconnect', true);

  // ---------- C. Finish via 6 passes, offline rematch survives reconnect ----------
  for (let i = 0; i < 6; i++) {
    const t = await app(H.p, () => window.__st().turn);
    const m = t === 0 ? H.p : G.p, o = t === 0 ? G.p : H.p;
    await m.waitForFunction(() => !window.__scrabbleApp.outbox, null, { timeout: 10000 });
    const s = await app(m, () => { window.__scrabbleApp._applyLocalAction('ACTION_PASS', {}); return window.__st().seq; });
    await o.waitForFunction((x) => window.__scrabbleApp.view?.seq === x, s, { timeout: 10000 });
  }
  ok('C1 game finished', (await app(H.p, () => window.__st().status)) === 'finished');
  await H.p.waitForFunction(() => !window.__scrabbleApp.outbox, null, { timeout: 10000 });
  const oldGame = await app(H.p, () => window.__st().gameId);
  await H.c.setOffline(true); await H.p.waitForTimeout(500);
  await app(H.p, () => window.__scrabbleApp._startRematch());
  // reload while offline to prove the queued rematch is persisted, then come back online
  const swControlled = await H.p.evaluate(() => Boolean(navigator.serviceWorker?.controller));
  if (swControlled) {
    await H.p.reload();
    await H.p.waitForFunction(() => window.__scrabbleApp);
    const hasOutbox = await app(H.p, () => Boolean(window.__scrabbleApp.outbox?.actions?.length));
    ok('C2a queued rematch survived offline reload', hasOutbox);
  }
  await H.c.setOffline(false);
  if (!swControlled) {
    await H.p.reload();
    await H.p.waitForFunction(() => window.__scrabbleApp);
  }
  // The server deals rematches (v57+), so the new game id only exists once the queued action reaches it
  await H.p.waitForFunction((g) => window.__scrabbleApp.view?.gameId && window.__scrabbleApp.view.gameId !== g, oldGame, { timeout: 20000 });
  const newGame = await app(H.p, () => window.__scrabbleApp.view.gameId);
  await G.p.waitForFunction((g) => window.__scrabbleApp.view?.gameId === g, newGame, { timeout: 20000 });
  ok('C2 offline rematch survived reload + reconnect', newGame !== oldGame);

  // ---------- D. XSS via localStorage is rejected ----------
  const X = await ctx();
  await X.p.evaluate(async () => {
    const { createGame } = await import('./js/game.js');
    const st = createGame({ roomId: 'XSSX-XSSX' }); st.guestJoined = true;
    st.board[7][7] = { ...st.bag.pop(), letter: '<img src=x onerror=alert(1)>' };
    localStorage.setItem('zach_scrabble_saved_match_v2', JSON.stringify({ role: 'ai', name: 'x', state: st, aiDifficulty: 'easy' }));
  });
  await X.p.reload(); await X.p.waitForFunction(() => window.__scrabbleApp);
  await X.p.waitForTimeout(500);
  ok('D1 malicious saved state discarded', await X.p.evaluate(() => localStorage.getItem('zach_scrabble_saved_match_v2') === null
    && Object.keys(JSON.parse(localStorage.getItem('zach_scrabble_games_v1') || '{"games":{}}').games).length === 0));

  // ---------- E. Pass & Play ----------
  await X.p.click('#passplay-btn');
  await X.p.fill('#pp-p1-input', 'Cat'); await X.p.fill('#pp-p2-input', 'Dog');
  await X.p.click('#pp-start-btn');
  const shield1 = await X.p.isVisible('#pass-shield');
  const first = await X.p.textContent('#pass-shield-next');
  await X.p.click('#pass-shield-ready-btn');
  await waitDict(X.p);
  await playTurn(X.p);
  const shield2 = await X.p.isVisible('#pass-shield');
  const next = await X.p.textContent('#pass-shield-next');
  const idx = await app(X.p, () => [window.__scrabbleApp.myIndex, window.__st().turn]);
  ok('E1 pass & play shield + handoff', shield1 && shield2 && first !== next && idx[0] === idx[1], `${first} -> ${next}`);

  // ---------- F. LAN pairing via paste codes ----------
  const L1 = await ctx(), L2 = await ctx();
  await L1.p.fill('#player-name-input', 'Hosty'); await L1.p.click('#lan-mode-btn');
  await L1.p.waitForFunction(() => window.__scrabbleApp.lanLobby.currentCode, null, { timeout: 10000 });
  const offer = await app(L1.p, () => window.__scrabbleApp.lanLobby.currentCode);
  await L2.p.fill('#player-name-input', 'Guesty'); await L2.p.click('#lan-mode-btn');
  await L2.p.click('#lan-tab-join');
  await L2.p.fill('#lan-code-input', offer); await L2.p.press('#lan-code-input', 'Enter');
  await L2.p.waitForFunction(() => window.__scrabbleApp.lanLobby.currentCode, null, { timeout: 10000 });
  const answer = await app(L2.p, () => window.__scrabbleApp.lanLobby.currentCode);
  await L1.p.fill('#lan-code-input', answer); await L1.p.press('#lan-code-input', 'Enter');
  await L2.p.waitForFunction(() => window.__scrabbleApp.view?.myIndex === 1, null, { timeout: 15000 });
  ok('F1 LAN connected, guest has view', true, `offer ${offer.length} chars`);
  const guestHasNoState = await app(L2.p, () => window.__scrabbleApp.canonicalState === null && !('bag' in window.__scrabbleApp.view));
  ok('F2 LAN guest never sees host rack/bag', guestHasNoState);
  await waitDict(L1.p);
  for (let i = 0; i < 2; i++) {
    const t = await app(L1.p, () => window.__st().turn);
    const before = await seq(L2.p);
    if (t === 0) await playTurn(L1.p);
    else await L2.p.evaluate(() => window.__scrabbleApp._applyLocalAction('ACTION_PASS', {}));
    await L2.p.waitForFunction((b) => window.__scrabbleApp.view.seq > b, before, { timeout: 10000 });
  }
  ok('F3 LAN moves both directions', (await seq(L1.p)) === (await seq(L2.p)), `seq=${await seq(L1.p)}`);

  // ---------- G. AI hard + offline reload from SW cache ----------
  const A = await ctx();
  await A.p.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready.then(() => true), null, { timeout: 15000 });
  await A.p.reload(); await A.p.waitForFunction(() => navigator.serviceWorker.controller);
  await A.p.waitForTimeout(1500);
  await A.c.setOffline(true);
  await A.p.reload(); await A.p.waitForFunction(() => window.__scrabbleApp, null, { timeout: 10000 });
  await waitDict(A.p);
  ok('G1 app + dictionary load offline from SW cache', true);
  await A.p.click('#ai-open-btn'); await A.p.click('.btn-ai[data-ai="hard"]');
  await A.p.waitForFunction(() => window.__st());
  const t0 = await app(A.p, () => window.__st().turn);
  if (t0 === 0) await playTurn(A.p);
  await A.p.waitForFunction(() => window.__st().turn === 0 && window.__st().seq > 1, null, { timeout: 10000 });
  ok('G2 AI hard moves offline', true);

  // ---------- H. Tile tracker, hint, post-game review (AI game) ----------
  const R = await ctx();
  await waitDict(R.p);
  await R.p.click('#ai-open-btn'); await R.p.click('.btn-ai[data-ai="easy"]');
  await R.p.waitForFunction(() => window.__st());
  await R.p.waitForFunction(() => window.__scrabbleApp.view?.turn === window.__scrabbleApp.view?.myIndex, null, { timeout: 15000 });
  const bar = await app(R.p, () => ({
    state: document.getElementById('action-bar').dataset.state,
    visible: [...document.querySelectorAll('#action-bar button')].filter((b) => b.offsetParent).map((b) => b.id),
    dock: document.querySelectorAll('.dock-row button').length,
    hud: [...document.querySelectorAll('.hud-actions button')].filter((b) => b.offsetParent).map((b) => b.id),
  }));
  ok('H1 my turn vs AI: action bar shows Swap, Pass, Hint; dock is shuffle + rack; top bar is just the menu',
    bar.state === 'idle' && ['btn-swap', 'btn-pass', 'btn-hint'].every((id) => bar.visible.includes(id)) && bar.dock === 1 &&
      JSON.stringify(bar.hud) === '["menu-btn"]', JSON.stringify(bar));
  await R.p.click('#btn-hint');
  await R.p.waitForFunction(() => /Best play: \d+ pts/.test(document.getElementById('toast').textContent), null, { timeout: 10000 });
  await R.p.click('#btn-hint');
  await R.p.waitForFunction(() => /(row|column) /.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
  ok('H2 hint gives score then location', true, await R.p.textContent('#toast'));
  await R.p.click('#menu-btn');
  await R.p.click('#info-bag-count');
  const tracker = await app(R.p, () => {
    const v = window.__scrabbleApp.view;
    const shown = Number(document.querySelector('.tracker-chip').textContent.split(' ')[0]);
    return { shown, expected: v.bagCount + v.opponentRackCount };
  });
  ok('H3 tile tracker unseen = bag + opponent rack', tracker.shown === tracker.expected, JSON.stringify(tracker));
  if (process.env.SHOTS) await R.p.screenshot({ path: `${process.env.SHOTS}/tracker.png` });
  await R.p.click('#tracker-close-btn');
  ok('H3b tracker replaces the menu (one sheet at a time)', !(await R.p.isVisible('#menu-modal')));
  // Play a few turns, then pass out the game
  // Play the game out (my moves via the medium AI picker)
  for (let i = 0; i < 80 && (await app(R.p, () => window.__st().status)) === 'playing'; i++) {
    await R.p.waitForFunction(() => {
      const st = window.__st();
      return st.status !== 'playing' || (st.turn === 0 && !st.pendingEndGame);
    }, null, { timeout: 20000 });
    if ((await app(R.p, () => window.__st().status)) !== 'playing') break;
    await playTurn(R.p);
  }
  await R.p.waitForSelector('#gameover-modal:not(.hidden)', { timeout: 15000 });
  if (process.env.SHOTS) await R.p.screenshot({ path: `${process.env.SHOTS}/gameover.png` });
  await R.p.click('#review-btn');
  await R.p.waitForSelector('.review-row', { timeout: 30000 });
  const rows = await R.p.$$eval('.review-row', (els) => els.length);
  await R.p.click('.review-row:not(.perfect)');
  await R.p.click('#review-legend [data-show=best]');
  const overlay = await R.p.$$eval('.mb-tile.mb-played, .mb-tile.mb-best', (els) => els.length);
  if (process.env.SHOTS) await R.p.screenshot({ path: `${process.env.SHOTS}/review.png` });
  const archived = await R.p.evaluate(async () => (await (await import('./js/archive.js')).listArchivedGames()).length);
  ok('H4 review lists my turns, shows moves on board, game archived', rows >= 4 && overlay > 0 && archived >= 1, `rows=${rows} overlay=${overlay} archived=${archived}`);
  // With no hints used the summary must not render the literal text "null".
  const summaryNoHints = await R.p.evaluate(() => {
    const a = window.__scrabbleApp;
    a.hintsUsed.clear();
    a._renderReview();
    return document.getElementById('review-modal').textContent;
  });
  ok('H5 review shows no "null" text', !/null|undefined/.test(summaryNoHints), summaryNoHints.slice(0, 120));

  // ---------- I. Word lists: NWL by default, Collins on request (remembered) ----------
  const W1 = await ctx();
  await W1.p.click('#ai-open-btn'); await W1.p.click('.btn-ai[data-ai="easy"]');
  await W1.p.waitForFunction(() => window.__st());
  const lex1 = await app(W1.p, () => window.__st().lexicon);
  await W1.p.click('#menu-btn');
  const chip = await W1.p.textContent('#info-lexicon');
  await W1.p.click('#menu-close-btn');
  await app(W1.p, () => window.__scrabbleApp._leaveRoom?.() ?? window.__scrabbleApp._enterMode(null, null));
  await W1.p.reload(); await W1.p.waitForFunction(() => window.__scrabbleApp);
  await W1.p.click('#lobby-settings-btn');
  await W1.p.click('.seg-btn[data-lexicon="collins"]');
  await W1.p.click('#settings-close-btn');
  await W1.p.reload(); await W1.p.waitForFunction(() => window.__scrabbleApp);
  const remembered = await W1.p.getAttribute('.seg-btn[data-lexicon="collins"]', 'aria-checked');
  await W1.p.click('#ai-open-btn'); await W1.p.click('.btn-ai[data-ai="easy"]');
  await W1.p.waitForFunction(() => window.__st());
  const lex2 = await app(W1.p, () => window.__st().lexicon);
  ok('I1 NWL default, Collins switch remembered', lex1 === 'nwl' && chip === 'NWL' && remembered === 'true' && lex2 === 'collins', `${lex1}/${chip} -> ${lex2}`);

  // ---------- J. Daily puzzle: offline, best move, stars, streak; saved games untouched ----------
  const D = await ctx();
  await D.p.waitForFunction(() => navigator.serviceWorker.ready.then(() => true), null, { timeout: 15000 });
  await D.p.reload(); await D.p.waitForFunction(() => navigator.serviceWorker.controller);
  await D.p.waitForTimeout(1500);
  await D.p.click('#ai-open-btn'); await D.p.click('.btn-ai[data-ai="easy"]');
  await D.p.waitForFunction(() => window.__st());
  await D.c.setOffline(true);
  await D.p.reload(); await D.p.waitForFunction(() => window.__scrabbleApp);
  await D.p.waitForSelector('#daily-btn:not(.hidden)', { timeout: 10000 });
  await D.p.click('#daily-btn');
  await D.p.waitForFunction(() => window.__scrabbleApp.localKind === 'puzzle' && window.__scrabbleApp._dictionary().isLoaded(), null, { timeout: 15000 });
  const solved = await D.p.evaluate(async () => {
    const a = window.__scrabbleApp;
    const { placementsForMove } = await import('./js/puzzle.js');
    const best = a.puzzle.data.top[0];
    const used = new Set();
    const pending = placementsForMove(a.puzzle.board, best).map((pl) => {
      const t = a.view.myRack.find((x) => !used.has(x.id) && (pl.isBlank ? x.isBlank : x.letter === pl.letter));
      used.add(t.id);
      return { row: pl.row, col: pl.col, tile: t.isBlank ? { ...t, assignedLetter: pl.letter } : t };
    });
    a._submitPuzzle(pending);
    return { best: best.s, stars: document.querySelector('.puzzle-stars')?.textContent };
  });
  await D.p.click('#puzzle-body button:has-text("Done")');
  await D.p.waitForSelector('#daily-btn:not(.hidden)');
  const card = await D.p.getAttribute('#daily-btn', 'title');
  const resumeVisible = await D.p.isVisible('#games-list .game-row');
  ok('J1 daily puzzle offline: best move = 5 stars, card updated, saved AI game kept',
    solved.stars === '★★★★★' && card.includes(`${solved.best}/${solved.best}`) && resumeVisible, `${solved.stars} "${card}" resume=${resumeVisible}`);
  if (process.env.SHOTS) {
    await D.p.click('#daily-btn');
    await D.p.waitForSelector('#puzzle-modal:not(.hidden)', { timeout: 5000 }).catch(() => {});
    await D.p.screenshot({ path: `${process.env.SHOTS}/puzzle.png` });
  }

  // ---------- K. Matched AI plays at the player's level ----------
  const M = await ctx();
  await waitDict(M.p);
  await M.p.click('#ai-open-btn'); await M.p.click('.btn-ai[data-ai="matched"]');
  await M.p.waitForFunction(() => window.__st());
  for (let i = 0; i < 3; i++) {
    await M.p.waitForFunction(() => window.__st().turn === 0, null, { timeout: 15000 });
    await playTurn(M.p);
  }
  await M.p.waitForFunction(() => window.__st().turn === 0, null, { timeout: 15000 });
  const aiTurns = await app(M.p, () => window.__st().history.filter((h) => h.playerIndex === 1).length);
  const label = await M.p.textContent('#hud-p1-name');
  ok('K1 matched AI game plays', aiTurns >= 3 && label === 'AI · Match', `${aiTurns} AI turns, ${label}`);

  // ---------- L. Replays: from game over, and a shared link opened on another device ----------
  {
    const RH = await ctx(), RG = await ctx();
    await waitDict(RH.p); await waitDict(RG.p);
    await RH.p.fill('#player-name-input', 'Ann');
    await RH.p.click('#create-room-btn');
    await RH.p.waitForFunction(() => window.__scrabbleApp.roomId && !window.__scrabbleApp.outbox, null, { timeout: 10000 });
    const rid = await app(RH.p, () => window.__scrabbleApp.roomId);
    await RG.p.goto(BASE + '#room=' + rid); await RG.p.reload(); await RG.p.waitForFunction(() => window.__scrabbleApp);
    await waitDict(RG.p);
    await RG.p.fill('#guest-name-input', 'Bob');
    await RG.p.click('#confirm-join-btn');
    await RH.p.waitForFunction(() => window.__st()?.guestJoined === true, null, { timeout: 10000 });
    const step = async (fn) => {
      const t = await app(RH.p, () => window.__st().turn);
      const m = t === 0 ? RH.p : RG.p, o = t === 0 ? RG.p : RH.p;
      await m.waitForFunction(() => !window.__scrabbleApp.outbox, null, { timeout: 10000 });
      const r = await fn(m);
      await o.waitForFunction((x) => window.__scrabbleApp.view?.seq === x, r.seq ?? r, { timeout: 10000 });
    };
    for (let i = 0; i < 3; i++) await step(playTurn);
    for (let i = 0; i < 6; i++) await step((m) => app(m, () => { window.__scrabbleApp._applyLocalAction('ACTION_PASS', {}); return window.__st().seq; }));
    await RH.p.waitForSelector('#gameover-modal:not(.hidden)', { timeout: 10000 });
    await RH.p.waitForFunction(() => !window.__scrabbleApp.outbox, null, { timeout: 10000 });
    await RH.p.click('#replay-btn');
    await RH.p.waitForSelector('#replay-modal:not(.hidden)');
    const shareVisible = await RH.p.isVisible('#replay-share-btn');
    const gid = await app(RH.p, () => window.__scrabbleApp.replay.state.gameId);
    // Share: capture the link instead of opening the system share sheet
    await RH.p.evaluate(() => { navigator.share = async ({ url }) => { window.__sharedUrl = url; }; });
    await RH.p.click('#replay-share-btn');
    const sharedUrl = await RH.p.waitForFunction(() => window.__sharedUrl).then((x) => x.jsonValue());
    await RH.p.evaluate(() => { window.__sharedUrl = null; });
    await RH.p.click('#replay-share-btn');
    const sharedAgain = await RH.p.waitForFunction(() => window.__sharedUrl).then((x) => x.jsonValue());
    const replayId = (sharedUrl.match(/#replay=([A-Za-z0-9_-]{22})$/) || [])[1];
    const served = replayId ? await (await fetch(`${WORKER}/replay/${replayId}`)).text() : '';
    ok('L0 replay link is a random id; neither link nor served game contains the room code',
      Boolean(replayId) && sharedAgain === sharedUrl && !sharedUrl.includes(rid) && served.includes(gid) && !served.includes(rid),
      sharedUrl);
    const openReplay = async (hash) => {
      const V = await ctx();
      await V.p.goto(`${BASE}${hash}`); await V.p.reload(); await V.p.waitForFunction(() => window.__scrabbleApp);
      await V.p.waitForSelector('#replay-modal:not(.hidden)', { timeout: 10000 });
      await V.p.click('[data-step="last"]');
      return V;
    };
    const V = await openReplay(`#replay=${replayId}`);
    const caption = await V.p.textContent('#replay-caption');
    if (process.env.SHOTS) await V.p.screenshot({ path: `${process.env.SHOTS}/replay.png` });
    const total = await app(RH.p, () => window.__st().history.length);
    ok('L1 replay from game over + shared link on another device', shareVisible && total >= 9 && caption.startsWith(`${total}/${total} · `) && /(wins|draw)$/.test(caption), caption);
    const legacy = await openReplay(`#replay=${rid}/${gid}`);
    const legacyCaption = await legacy.p.textContent('#replay-caption');
    const syncStatus = (await fetch(`${WORKER}/room/${rid}/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status;
    ok('L2 old room-code replay links still open; legacy /sync route is gone', legacyCaption === caption && syncStatus === 404, `sync=${syncStatus}`);
  }

  // ---------- M. Word study: a rejected word becomes a card; a session runs offline ----------
  {
    const S = await ctx();
    await waitDict(S.p);
    await S.p.click('#ai-open-btn'); await S.p.click('.btn-ai[data-ai="easy"]');
    await S.p.waitForFunction(() => window.__st()?.turn === 0, null, { timeout: 15000 });
    // Try a phony across the centre: the dictionary rejects it and it is logged for study
    const phony = await S.p.evaluate(() => {
      const a = window.__scrabbleApp;
      const rack = window.__st().players[0].rack.filter((t) => !t.isBlank);
      const res = a._applyLocalAction('ACTION_PLAY', { placements: rack.slice(0, 5).map((t, i) => ({ row: 7, col: 5 + i, tileId: t.id })) });
      return res.ok ? null : (res.invalidWords || [])[0];
    });
    await S.p.click('#menu-btn');
    await S.p.click('#leave-game-btn');
    await S.c.setOffline(true);
    await S.p.waitForSelector('#study-btn:not(.hidden)', { timeout: 10000 });
    await S.p.click('#study-btn');
    await S.p.waitForSelector('#study-modal:not(.hidden) .study-tiles');
    const first = await S.p.$$eval('#study-body .study-tile', (els) => els.map((e) => e.textContent).join(''));
    let correct = 0;
    for (let i = 0; i < 10; i++) {
      const word = await S.p.$$eval('#study-body .study-tile', (els) => els.map((e) => e.textContent).join(''));
      const valid = await S.p.evaluate(async (w) => {
        const { dictionaryFor } = await import('./js/dictionary.js');
        return dictionaryFor('nwl').isValidWord(w);
      }, word);
      await S.p.locator('#study-body').getByRole('button', { name: valid ? 'Word' : 'Not a word', exact: true }).click();
      if (await S.p.isVisible('#study-body .study-right')) correct++;
      await S.p.click('#study-body button:has-text("Next")');
    }
    const result = await S.p.textContent('#study-body .study-result');
    if (process.env.SHOTS) await S.p.screenshot({ path: `${process.env.SHOTS}/study.png` });
    ok('M1 study: rejected word first, 10-card session offline, all answered right', (!phony || first === phony) && correct === 10 && /10\/10/.test(result), `phony=${phony} first=${first} ${result}`);
  }

  // ---------- N. Two online games at once: lobby list, offline move sent from the lobby, badge ----------
  {
    const P = await ctx(), Q = await ctx();
    await waitDict(P.p); await waitDict(Q.p);
    await P.p.fill('#player-name-input', 'Pat');
    const toLobby = async (x) => {
      await x.p.click('#menu-btn');
      await x.p.click('#leave-game-btn');
      await x.p.waitForSelector('#lobby-home:not(.hidden)');
    };
    const newRoom = async () => {
      await P.p.click('#create-room-btn');
      await P.p.waitForFunction(() => window.__scrabbleApp.roomId && !window.__scrabbleApp.outbox, null, { timeout: 10000 });
      const id = await app(P.p, () => window.__scrabbleApp.roomId);
      await Q.p.goto(BASE + '#room=' + id); await Q.p.reload(); await Q.p.waitForFunction(() => window.__scrabbleApp);
      await waitDict(Q.p);
      await Q.p.fill('#guest-name-input', 'Quinn');
      await Q.p.click('#confirm-join-btn');
      await P.p.waitForFunction(() => window.__st()?.guestJoined === true, null, { timeout: 10000 });
      await Q.p.waitForFunction(() => window.__scrabbleApp.view && !window.__scrabbleApp.outbox, null, { timeout: 10000 });
      await toLobby(P); await toLobby(Q);
      return id;
    };
    // Q joining via #room= put that URL on the page; go back to the plain lobby between rooms
    const r1 = await newRoom();
    await Q.p.goto(BASE); await Q.p.waitForFunction(() => window.__scrabbleApp);
    const r2 = await newRoom();
    const refresh = (x) => app(x.p, () => window.__scrabbleApp._refreshRemoteGames({ force: true }));
    await refresh(P); await refresh(Q);
    const rows = (x) => x.p.$$eval('#games-list .game-row', (els) => els.map((e) => e.textContent));
    const pRows = await rows(P);
    ok('N1 lobby lists both online games', pRows.length === 2 && pRows.every((t) => /vs Quinn/.test(t)), JSON.stringify(pRows));

    // Whoever's turn it is in room 1 opens it, plays offline, goes back to the lobby, then comes online
    const r1Turn = await app(P.p, (id) => JSON.parse(localStorage.getItem('zach_scrabble_games_v1')).games[`room:${id}`].state.turn, r1);
    const mover = r1Turn === 0 ? P : Q, waiter = r1Turn === 0 ? Q : P;
    await app(mover.p, (id) => window.__scrabbleApp._resumeSavedMatch(`room:${id}`), r1);
    await mover.p.waitForFunction(() => window.__scrabbleApp.room?.state === 'connected' && window.__scrabbleApp.view, null, { timeout: 10000 });
    await waitDict(mover.p);
    await mover.c.setOffline(true);
    await mover.p.waitForTimeout(300);
    const played = await playTurn(mover.p);
    await toLobby(mover);
    const queued = await app(mover.p, (id) => JSON.parse(localStorage.getItem('zach_scrabble_games_v1')).games[`room:${id}`].outbox?.actions.length, r1);
    await mover.c.setOffline(false);
    await mover.p.waitForFunction((id) => !JSON.parse(localStorage.getItem('zach_scrabble_games_v1')).games[`room:${id}`].outbox, r1, { timeout: 15000 });
    // Seat-bound rooms (v57+) only answer a seat holder: ask as the mover, with their stored seat token
    const seat = await app(mover.p, (id) => {
      const idx = window.__scrabbleApp.myIndex;
      return { idx, token: JSON.parse(localStorage.getItem('zach_scrabble_seat_tokens_v1') || '{}')[`${id}:${idx}`] || '' };
    }, r1);
    const serverSeq = await (await fetch(`${WORKER === 'prod' ? 'https://zach-scrabble-push.rapid-paper-2f00.workers.dev' : WORKER}/room/${r1}/state?player=${seat.idx}`, { headers: { 'X-Seat-Token': seat.token } })).json().then((d) => (d.playerView || d.gameState).seq);
    ok('N2 offline move queued, then sent from the lobby', queued === 1 && serverSeq === played.seq, `queued=${queued} server=${serverSeq} local=${played.seq}`);

    await refresh(waiter);
    const waiterRows = await rows(waiter);
    const r1Row = waiterRows.find((t) => /Your turn/.test(t));
    const badge = await app(waiter.p, async () => (await import('./js/archive.js')).kvGet('myTurnGames'));
    const r2Turn = await app(waiter.p, (id) => JSON.parse(localStorage.getItem('zach_scrabble_games_v1')).games[`room:${id}`].state.turn, r2);
    const waiterIdx = waiter === P ? 0 : 1;
    const expectBadge = [`room:${r1}`, ...(r2Turn === waiterIdx ? [`room:${r2}`] : [])].sort();
    if (process.env.SHOTS) await waiter.p.screenshot({ path: `${process.env.SHOTS}/games-list.png` });
    ok('N3 other player sees "Your turn" first; badge list matches', !!r1Row && /Your turn/.test(waiterRows[0]) && JSON.stringify([...(badge || [])].sort()) === JSON.stringify(expectBadge),
      `${JSON.stringify(waiterRows)} badge=${JSON.stringify(badge)}`);
  }

  // ---------- O. Move timer (needs wrangler dev --var DEV_HOUR_MS:1000, so "24h" is 24 seconds) ----------
  if (process.env.TIMER) {
    const P = await ctx(), Q = await ctx();
    await waitDict(P.p); await waitDict(Q.p);
    await P.p.fill('#player-name-input', 'Tia');
    await P.p.click('#lobby-settings-btn');
    await P.p.click('.seg-btn[data-timer="24"]');
    await P.p.click('#settings-close-btn');
    await P.p.click('#create-room-btn');
    await P.p.waitForFunction(() => window.__scrabbleApp.roomId && !window.__scrabbleApp.outbox, null, { timeout: 10000 });
    const id = await app(P.p, () => window.__scrabbleApp.roomId);
    await Q.p.goto(BASE + '#room=' + id); await Q.p.reload(); await Q.p.waitForFunction(() => window.__scrabbleApp);
    await waitDict(Q.p);
    await Q.p.fill('#guest-name-input', 'Uma');
    await Q.p.click('#confirm-join-btn');
    await P.p.waitForFunction(() => window.__st()?.guestJoined === true, null, { timeout: 10000 });
    const turn = await app(P.p, () => window.__st().turn);
    const first = turn === 0 ? P : Q, second = turn === 0 ? Q : P;
    await first.p.waitForFunction(() => window.__scrabbleApp.deadlineAt, null, { timeout: 10000 });
    const d1 = await app(first.p, () => ({ left: window.__scrabbleApp.deadlineAt - Date.now(), chip: document.getElementById('timer-chip').textContent,
      chipShown: !document.getElementById('timer-chip').classList.contains('hidden'), limit: window.__st().turnLimitHours }));
    const otherChip = await app(second.p, () => !document.getElementById('timer-chip').classList.contains('hidden'));
    ok('O1 timed room: deadline from server, chip only for the player to move', d1.limit === 24 && d1.left > 15000 && d1.left <= 24000 && d1.chipShown && !otherChip, JSON.stringify(d1));
    // A move restarts the clock for the other player
    const r = await playTurn(first.p);
    await second.p.waitForFunction((x) => window.__scrabbleApp.view?.seq === x && window.__scrabbleApp.deadlineAt, r.seq, { timeout: 10000 });
    const left2 = await app(second.p, () => window.__scrabbleApp.deadlineAt - Date.now());
    // Then nobody moves: the second player forfeits at the deadline, even if ahead
    await P.p.waitForFunction(() => window.__st()?.status === 'finished', null, { timeout: 40000 });
    await Q.p.waitForFunction(() => window.__st()?.status === 'finished', null, { timeout: 10000 });
    const end = await app(P.p, () => window.__st().endSummary);
    const secondIdx = second === P ? 0 : 1;
    await first.p.waitForSelector('#gameover-modal:not(.hidden)');
    const line = await first.p.textContent('#gameover-modal');
    if (process.env.SHOTS) await first.p.screenshot({ path: `${process.env.SHOTS}/timeout.png` });
    ok('O2 move restarts clock; silent player forfeits at the deadline', left2 > 15000 && end.reason === 'timeout' && end.timedOutIndex === secondIdx && end.winnerIndex === 1 - secondIdx && /ran out of time/.test(line),
      `left2=${left2} ${JSON.stringify(end)}`);
  }
} catch (e) {
  results.push('ERROR ' + (e.stack || e).toString().split('\n').slice(0, 3).join(' | '));
  process.exitCode = 1;
} finally {
  console.log(results.join('\n'));
  console.log('page errors:', errors.length ? errors : 'none');
  if (results.some((r) => r.startsWith('FAIL ') || r.startsWith('ERROR ')) || errors.length > 0) {
    process.exitCode = 1;
  }
  await browser.close();
}
