# Opening Engine — v1 Error Postmortem, Option A Compromises & Upgrade Roadmap

This document records:
1. **What broke in the v1 compiled opening bundle** (`c211ad0`) and why the app prescribed blunders.
2. **Exact measured corruption numbers** across all three v1 repertoires.
3. **Every fix and hard guardrail** added in v2 so this class of bug cannot ship again.
4. **The exact compromises made in v2 (Option A)** to recompile cleanly within ~1.5 hours on Colab Pro A100.
5. **The zero-rewrite roadmap** for future upgrades (`SF d24–26`, `800–1,200` nodes, split `1.d4` vs flank, LumbrasGigaBase `.7z`, Berlin/additional GM repertoires).

---

## 1. v1 Postmortem — What Went Wrong

The app UI (`OpeningsArena.tsx`, `PracticeView.tsx`, `openingTrainer.ts`, `openingSrs.ts`) had **zero bugs** — it faithfully drilled the compiled JSON files in `public/openings/`. All bad moves originated from **four interlocking bugs in the offline compiler pipeline**:

### Bug 1 — Broken Lc0 v0.32.1 verbose move-stats regex (`scripts/openings/engines.py`)
The original regex used lazy wildcards with an optional trailing `Q:` group:
```python
r"info string\s+([a-h][1-8][a-h][1-8][qrbn]?)\s+.*?N:\s*(\d+).*?P:\s*([\d.]+)%.*?(?:Q:\s*([-\d.]+))?"
```
On real Lc0 v0.32.1 output:
```text
info string e2e4  (332 ) N:    4211 (+12) (P: 21.45%) (WL:  0.04231) (D: 0.812) (M: 42.1) (Q:  0.04231)
```
the lazy `.*?` followed by the optional `(?:Q:...)?` matched immediately after `%` and returned `Q = None` **100% of the time**.
- `q_by_move` was always empty (`{}`).
- Every move — including **unvisited `N: 0` blunders** — fell back to the root position's `win_stm`.
- That also made `candidates[0].win_stm - candidates[1].win_stm == 0.0` almost everywhere, triggering wasteful `25k` tie-breaks on ~96% of nodes (`417 / 353 / 483` out of `500`).

### Bug 2 — Fabricated `cp = 0` + mixed SF/Lc0 WDL scales (`scripts/openings/compiler.py`)
When an Lc0 move (including unvisited `N: 0` moves poisoned by Bug 1) was absent from Stockfish MultiPV 5, `_merge_oracle_candidates()` executed:
```python
by_uci[u] = {"uci": u, "pv": [u], "cp": 0, "sf_win": lc0_win, "lc0_win": lc0_win, "win_stm": lc0_win}
```
Two failures compounded here:
- Unverified moves got `cp = 0`, single-move stub PV `[u]`, and **no `-0.1%` divergence penalty** applied to moves actually found by Stockfish.
- Raw Stockfish `UCI_ShowWDL` (~52% White / ~48% Black at 3600 Elo draw rates) was mixed directly with raw Lc0 BT4 WDL (~56–59% White / ~44% Black). So garbage moves stamped with raw Lc0 WDL beat real Stockfish GM moves and triggered fake warnings rejecting locked GM spines (`g1f3`, `c2c3`, `d2d4`, `g8f6`, `e7e6`).

### Bug 3 — Cross-engine response-card delta inflation (`scripts/openings/compiler.py`)
`_build_response_cards()` compared a 1-node Lc0 parent win% against a Stage 2 blended Stockfish+Lc0 child win%. Because Lc0 and Stockfish WDL sit on different scales, sound sidelines like `1.e4 d5` had their win% drop inflated by `+5–8%`.

### Bug 4 — Validator trusted poisoned fields (`scripts/openings/validator.py`)
`validator.py` verified legality, DAG acyclicity, payload size, and `best.deltaWin <= 0.5`, **but never checked**:
- `len(best.pv) >= 2` (missed hundreds of stub `[uci]` entries),
- `best.sfDeltaWin <= 0.5` (no independent Stockfish delta floor),
- losing `cp` values or minimax blunder plunges (`parent_cp >= -50 -> child_cp <= -150`).

---

## 2. Measured v1 Corruption Audit

Auditing the shipped v1 bundle (`c211ad0`):

| Repertoire | Player nodes | `cp == 0` nodes | `len(pv) <= 1` | Already-lost (`cp <= -150`) | Example bad moves prescribed |
| --- | ---: | ---: | ---: | ---: | --- |
| `white-e4-compact` | 500 | **328 (65.6%)** | 320 | **63** | `1.e4 c5 2.Ne2?!`, `1.e4 e6 2.c3?!`, `1.e4 c6 2.d3?!`, `4.Bc4 Bc5 4.Bb3?!` |
| `black-e5-two-knights-berlin` | 500 | **233 (46.6%)** | 225 | **41** | `1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6 4.Ng5 Nh5??` (hangs `f7`) |
| `black-d4-nimzo-qgd-ragozin` | 500 | **347 (69.4%)** | 346 | **134** | `1.d4 Nc6?!`, `2.d5 f6??` (hangs knight), `2.Nf3 a6 3.d5 Ne5??` (`-759 cp`) |

Locked GM spines wrongly rejected in v1 due to Bugs 1 & 2:
- White: `g1f3` (vs Sicilian), `c2c3` (Italian), `d2d4` (French), `g1f3` (Caro-Kann).
- Black `1.d4`: `g8f6` (twice, vs `1.d4` & `1.Nf3`), `e7e6` (vs `1.c4`).

---

## 3. Exact v2 Fixes & Guardrails

1. **Dedicated Lc0 verbose parser (`engines.py`)**
   - `parse_lc0_verbose_move_line()` parses `uci`, `N:`, `P:`, `WL:`, and `Q:` using separate non-optional regexes.
   - Moves with `visits == 0` return `q_val = None` (Lc0 prints `WL: -.-----` and a placeholder FPU `Q:` on unvisited nodes — never leaked).
   - `top_moves` contains **only** visited moves (`visits >= min_visits`) with real numeric `WL`/`Q`. Root `win_stm` fallback is permanently deleted.
   - Lc0 cache key bumped from `|lc0|n=...` to **`|lc0v2|n=...`** so all poisoned v1 Lc0 entries in Drive `eval_cache.jsonl` are ignored cleanly while **all clean Stockfish entries are reused**.
2. **Stockfish-anchored relative scoring (`compiler.py`)**
   - Every Stockfish `win_stm` (fresh **and** cached) is computed strictly via Lichess's `cp_to_win_pct(cp)` / `mate_to_win_pct(mate)` via `sf_line_win_pct()` — exact 1-to-1 parity with `src/engine/openingAccuracy.ts`.
   - Every candidate in `by_uci` MUST have a real Stockfish eval and PV (`sf.analyze_multipv` or explicit `sf.verify_move` for Lc0's visited `#1` bestmove / locked spine). Zero fabricated `cp = 0` entries possible.
   - Stockfish and Lc0 are combined strictly via **relative per-engine deltas** (`sf_delta` and `lc0_delta`), completely cancelling cross-engine WDL scale offsets.
   - `select_best_player_move()` enforces **both** `deltaWin <= 0.5%` and `sfDeltaWin <= 0.5%`, and persists `sfDeltaWin` on every player node.
   - `25k` Lc0 tie-breaks fire **only** when `>= 2` Stockfish-sound moves are within `0.25 win%`.
3. **Same-engine response cards (`compiler.py`)**
   - Stage 1 compares Lc0 1-node parent vs Lc0 1-node child.
   - Stage 2 compares Stockfish `d14` parent vs Stockfish `d14–16` child (`cp_to_win_pct` scale), with Band 1–2 club priority threshold tightened to `>= 2%`.
4. **Hard validator + notebook smoke test + manual spot-check (`validator.py`, `compile_openings_colab.ipynb`)**
   - Cell 3 asserts Lc0 `200`-node search returns `>= 2` visited `top_moves` with **distinct `win_stm` values** before starting any benchmark or compile.
   - `validator.py` hard-fails on `len(pv) < 2` (non-terminal), `sfDeltaWin > 0.5`, extreme SF/Lc0 disagreement (`deltaWin > 5.0`), `cp <= -200`, or minimax blunder plunges (`parent_cp >= -50 -> child_cp <= -150`).
   - Every release also undergoes a canonical GM-line spot-check (`1.e4 e5/c5/e6/c6`, Fried Liver `4.Ng5 d7d5`, `1.d4 g8f6`, etc.).

### Measured v2 Audit Results (Option A on Colab Pro NVIDIA L4, 12 vCPUs)

| Repertoire | Player / Opp | Size | Compile time | `min_cp` | `zero_cp` | `short_pv` | `max_sfDeltaWin` | Band 4 EFD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `white-e4-compact` | 500 / 494 | 1,729.8 KB | 6,341s | **-11** | 3 | **0** | **0.46%** | **8.29** |
| `black-e5-two-knights-berlin` | 500 / 435 | 1,631.4 KB | 5,803s | **-34** | 61 | **0** | **0.46%** | **4.00** |
| `black-d4-nimzo-qgd-ragozin` | 500 / 490 | 1,851.7 KB | 5,325s | **-42** | 46 | **0** | **0.46%** | **3.10** |

Notes from the v2 compile:
- Colab fell back from A100 to **NVIDIA L4** (`23 GB VRAM`, `52.96 GB RAM`, `12 vCPUs` — ~4× cheaper CU/hr with zero quality loss).
- `d8396fa` allowed SF-sound SF-vs-Lc0 disagreement (`sfDeltaWin <= 0.5%`, `deltaWin <= 5.0%`) and removed the discarded Stage 2 Lc0 2k card call (~35% faster).
- Because strict `sfDeltaWin <= 0.5%` was enforced, a few lower-ranked locked spines were automatically upgraded to pure SF #1 GM mainlines (e.g., White `3.Bc4` → **Ruy Lopez `3.Bb5`**, vs Sicilian **`3.Bb5` Rossolimo** kept at `+40 cp`, vs French `3.Nd2` → `3.Nc3`, vs Caro-Kann `2.Nf3` → `2.d4`; Black `1.d4 Nf6 2.c4 e6` → **Slav `2...c6`**, `1.c4` → `1...e5`, `1.Nf3` → `1...d5`).
- Cell 2 of `compile_openings_colab.ipynb` now copies executables & weights off Drive FUSE (`noexec`) to `/tmp/bin/` with `chmod 0o755` so future runs never hit `PermissionError`.

---

## 4. Compromises Made in v2 (Option A)

Option A was chosen to deliver a **clean, blunder-free GM bundle right now** without burning ~5+ hours of A100 compute units:

| Dimension | Option A (shipped in v2) | Full Target Spec (later) | Impact / Why Acceptable Now |
| --- | --- | --- | --- |
| Stockfish main-node depth | **`d22` MultiPV 5** | `d24–26` MultiPV 5 | Still ~3500+ Elo & 98–100% accuracy in opening positions; cuts runtime from ~5.5h (~52 CU) to ~1.5h (~15 CU). |
| Lc0 BT4 main-node budget | **`10k` nodes** (`25k` tie-break) | `10k` (`25k–50k` tie-break) | Full BT4 accuracy on A100 (`~0.4–0.7s/pos`). |
| Node budget per repertoire | **`500` player nodes** | `800–1,200` player nodes | Solid coverage through moves 6–10 on mainlines; rare sidelines fall back cleanly to Stage 2 response cards. |
| Black `1.d4` repertoire scope | **Shared 500 nodes across `1.d4`, `1.c4`, `1.Nf3`** | Dedicated `1.d4` + separate `1.c4/1.Nf3` | Shallower depth per root move (~170–250 nodes on `1.d4` mainlines), though still completely sound. |
| Band 4 OTB source | **111 TWIC archives (117,081 ≥2400 FIDE) + Lichess 2500+ Blitz (16,617)** | + LumbrasGigaBase `.7z` | Already massive, real master frequencies (65/35 OTB/Blitz blend, zero Rapid contamination). |
| `black-e5` Spanish choice | **Marshall Attack** only | Separate **Berlin** option/bundle | `build_black_e5_spec("berlin")` is already implemented in `config.py`. |

---

## 5. Future Improvement Roadmap (Zero-Rewrite Upgrade Path)

Everything in `MyDrive/elo_go_upp_openings/` is designed to be upgraded incrementally:

1. **Upgrade depth (`SF_DEPTH = 22 → 24` or `25`)**
   - Change `SF_DEPTH` in `compile_openings_colab.ipynb` and re-run.
   - **100% of `|lc0v2|` main/tie-break searches and `d14/d16` response-card evals are reused from `eval_cache.jsonl`.**
2. **Expand tree depth (`BUDGET = 500 → 800 → 1,200`)**
   - Raise `BUDGET` in Cell 3; the first 500 player nodes hit `eval_cache.jsonl` instantaneously, so compute goes purely to the deeper frontier (moves 9–14+).
3. **Split `black-d4` vs `black-flank-c4-nf3`**
   - Add a dedicated `black-flank-c4-nf3` entry in `config.py` so `1.d4` gets its full 500–800 node budget on Nimzo-Indian + QGD/Ragozin + Catalan + London.
4. **Add LumbrasGigaBase `.7z` OTB archive**
   - Upload to `MyDrive/elo_go_upp_openings/` and rerun CPU-only `build_freq_tables_colab.ipynb` (zero GPU cost) to enrich Band 4 frequencies beyond TWIC.
5. **Expand repertoire catalog & automate post-compile GM audit**
   - Ship optional Berlin Defense (`build_black_e5_spec("berlin")`), Sicilian Najdorf/Sveshnikov, and White `1.d4` (Catalan/QGD).
   - Promote the manual real-line spot-check script into a reusable `scripts/openings/audit_bundle.py` CLI invoked right after `validator.py`.
