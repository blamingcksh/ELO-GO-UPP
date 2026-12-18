# ELO GO UPP

Chess brain gym. No opening book bloat. Play games, sync games, fix brain leak, Elo go upp.

**Use live:** https://blamingcksh.github.io/ELO-GO-UPP/

![ELO GO UPP — Review board with interactive live move replay](docs/review-replay.png)

> [!CAUTION]
> **Side effect of ELO GO UPP may include:**
> - Finding out "genius attack" actually just donate rook in 1 move
> - Board flip on you so you must beat up own stupid move
> - Brain shock when `♞ g1 → f3` actually make sense without nerd wizard book (`Nxf7+`, `zwischenzug`, `4 plies` ❌ → **just look board** ✅)
> - Monkey finger frozen by Think Lock. No premove blunder.
> - ❌ Bring own API key → ✅ **BYOB (Bring Own Brain).** Zero login, zero excuse, ego humbled, Elo go upp.

---

## Why make this

Normal chess engine show green arrow. Brain go "oh yes makes sense" and learn nothing. Next game same blunder. Sad.

**ELO GO UPP** hide eval bar and make brain actually work:

- **Review (Autopsy)** — Pull games from Lichess, Chess.com, or PGN. Toggle **Fast** (mobile) or **Deep** (desktop) Stockfish scan. Flip board so you punish your own bad move. Replace weak opponent blunder with sharp Stockfish reply so even easy win hurt and teach. Step back and forward through best moves live on board.
- **Repeat (Isomorphic FSRS)** — Spaced repetition for mistake, backed by a lazy-loaded **1,500+ CC0 Lichess puzzle pool** + legal color/file transforms. Board look totally different while chess math stay same. No memorize picture. Brain must actually see pattern.
- **Gym** — Brutal from day one. Look 4+ moves ahead through blur/blind fog. Tap undefended pieces before clock die. Swipe left if move is fake trap, swipe right if move is real.
- **Lab (Opening Forge)** — Standard or Chess960. Invent own opening from move 1. Engine tell if idea good, risky, or losing — and play out how opponent punish it live on board.

---

## Good things

- **100% in browser** — Stockfish 18 WASM run local. Data live in IndexedDB only. No account, no server, no track.
- **Wood sound + haptic** — Real wood thud and clock tick, not ugly beep boop.
- **iPhone / iPad app feel** — Open link in Safari → Share → **Add to Home Screen**. Fullscreen stonks rook icon + auto refresh popup when new update drop.

---

## Run on own rock (local)

```bash
npm install
npm run dev
```

Verify data, run tests, and build:

```bash
npm run verify:data
npm test
npm run build
```

## License

MIT — see [LICENSE](LICENSE). Puzzle slice sourced from the open [Lichess Puzzle Database](https://database.lichess.org/#puzzles) (CC0).
