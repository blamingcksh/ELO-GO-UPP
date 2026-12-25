# ELO GO UPP — Opening Engine Compiler (Colab Pro 2500+)

This folder contains the **split 2-notebook Google Colab Pro pipeline** that builds GM-sound, 4-band opening repertoires (`b1` 1000–1400, `b2` 1400–1800, `b3` 1800–2200, **`b4` 2500+ Master/GM**) for offline 0 ms training on iPad.

> **Postmortem & Roadmap:** See [`ERRORS_AND_ROADMAP.md`](./ERRORS_AND_ROADMAP.md) for the v1 compiler incident postmortem, exact Option A (`SF d22`) compromises, and the zero-rewrite upgrade path to `SF d24–26` and `800–1,200` nodes.

## Why Two Notebooks?
So you never burn **A100 GPU compute units** on database downloads or PGN parsing:

1. **`build_freq_tables_colab.ipynb`** → Run on **CPU High-RAM**
   - Builds **Band 4 (`2500+`)** from **LumbrasGigaBase `.7z` / `.pgn`** in Google Drive (primary 2400+ OTB source) + **TWIC weekly zips** (fetched with a browser `User-Agent` header so TWIC doesn't return HTTP 403) + **Lichess 2500+ Blitz** (Lichess Rapid is never used for Band 4).
   - Builds **Bands 1–3** (`1000–2200`) from a single-pass Lichess Rapid stream + optional ELO GO UPP backup JSON blend.
   - Saves `freq_b1..b4.json.gz` and `human-b1..b4.bin` to `MyDrive/elo_go_upp_openings/freq/`.

2. **`compile_openings_colab.ipynb`** → Run on **A100 GPU**
   - Loads `freq_b1..b4.json.gz` from Drive.
   - Runs a **20-node benchmark cell first** and prints exact ETA before starting the full compile.
   - Compiles your 3 starter GM repertoires (default `budget = 500`, expandable to `800 / 1200` later reusing `eval_cache.jsonl`):
     - `white-e4-compact`: Mainline Italian (`c3+d3`) + Rossolimo/Moscow vs Sicilian + Tarrasch French + Two Knights Caro-Kann
     - `black-e5-two-knights-berlin`: `1…e5` (Two Knights vs `3.Bc4`; Marshall or Berlin toggle vs `3.Bb5`, no Petroff)
     - `black-d4-nimzo-qgd-ragozin`: Nimzo-Indian + QGD/Ragozin + Catalan/London answers
   - **Band 4 Oracle Stack (Option A default):** Stockfish `d22` (MultiPV 5) + Lc0 BT4 `10k` nodes (`25k` on close SF-sound tie-breaks `≤ 0.25 win%`), candidate lock **`Δ ≤ 0.5 win%`** anchored strictly on Stockfish `cp_to_win_pct` + relative Lc0 deltas, **Maia-2 disabled** (Lc0 BT4 policy + SF softmax for sparse 2500+ nodes). Easily upgradable to `d24–26` reusing Drive `eval_cache.jsonl`.
   - **Response Cards:** Stage 1 batched 1-node Lc0 BT4 screen over all off-tree legal moves; Stage 2 same-engine Stockfish check (`SF d14–16`) on non-trivial deviations and **high-frequency Band 1–2 club deviations (`≥ 2%`)**.
   - Runs hard validation (`validator.py`) and writes `elo-go-upp-openings-bundle.zip` to Drive.

## Dropping the Bundle Into the App
1. Download `elo-go-upp-openings-bundle.zip` from Google Drive.
2. Extract it into `public/openings/`.
3. Run `npm run build` and push to `main`.

## Local Validation & Tests
```powershell
python -m py_compile scripts/openings/__init__.py scripts/openings/config.py scripts/openings/freq_builder.py scripts/openings/engines.py scripts/openings/compiler.py scripts/openings/validator.py scripts/openings/test_compiler.py
python -m unittest scripts/openings/test_compiler.py
```
