"""Unit tests for the Colab Pro 2500+ Opening Engine compiler package.

Runs cleanly on bare Python 3.10+ (zero external deps required) for core math,
EvalCache, config invariants, optimizer, validator, and notebook JSON checks.
"""

from __future__ import annotations

import ast
import json
import tempfile
import unittest
from pathlib import Path

from scripts.openings.compiler import OpeningCompiler, select_best_player_move
from scripts.openings.config import (
    BAND_PROFILES,
    REPERTOIRE_SPECS,
    TWIC_HEADERS,
    build_black_e5_spec,
)
from scripts.openings.engines import (
    EvalCache,
    _normalize_lc0_result,
    cp_to_win_pct,
    move_accuracy,
    normalize_castling_uci,
    normalize_fen,
    parse_lc0_verbose_move_line,
    sf_line_win_pct,
)
from scripts.openings.freq_builder import PositionFreqTable, blend_tables, fnv1a_64
from scripts.openings.validator import validate_repertoire

OPENINGS_DIR = Path(__file__).resolve().parent


def _make_valid_rep() -> dict:
    return {
        "schemaVersion": 1,
        "id": "synthetic-gm",
        "color": "w",
        "root": "start w KQkq",
        "bands": {"b4": {"efd": 1.0, "coverageCurve": {"m4": 100.0}}},
        "nodes": {
            "start w KQkq": {
                "kind": "player",
                "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                "ply": 0,
                "reach": {"b4": 1.0},
                "best": {"uci": "e2e4", "cp": 25, "winStm": 52.3, "deltaWin": 0.0, "sfDeltaWin": 0.0, "pv": ["e2e4", "e7e5"]},
                "alts": [{"uci": "d2d4", "deltaWin": 0.3, "cp": 22}],
                "next": "after_e4 b KQkq",
            },
            "after_e4 b KQkq": {
                "kind": "opponent",
                "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
                "ply": 1,
                "reach": {"b4": 1.0},
                "probs": {"b4": {"e7e5": 0.5, "c7c5": 0.5}},
                "children": {},
                "cards": {
                    # Use minimal card stub only when python-chess isn't loaded; full legal check runs with chess.
                    "e7e5": ["g1f3", 0, 0, "g1f3 b8c6"],
                    "c7c5": ["g1f3", 0, 0, "g1f3 d7d6"],
                },
            },
        },
    }


class TestOpeningCompilerCore(unittest.TestCase):
    def test_win_and_accuracy_parity(self) -> None:
        self.assertAlmostEqual(cp_to_win_pct(0), 50.0, places=6)
        self.assertAlmostEqual(cp_to_win_pct(250) + cp_to_win_pct(-250), 100.0, places=6)
        self.assertEqual(move_accuracy(0.0), 100.0)
        self.assertEqual(move_accuracy(-3.0), 100.0)
        self.assertGreaterEqual(move_accuracy(0.25), 98.8)
        self.assertGreaterEqual(move_accuracy(1.2), 94.6)
        self.assertEqual(move_accuracy(999.0), 0.0)

    def test_lc0_castling_uci_normalization(self) -> None:
        import scripts.openings.engines as eng_mod
        if eng_mod.chess is None:
            # Verify fast path safely skips when python-chess isn't installed locally.
            self.assertEqual(normalize_castling_uci("any", "e1h1"), "e1h1")
            return
        fen_w = "r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/3P1N2/PPP2PPP/RNBQK2R w KQkq - 0 5"
        self.assertEqual(normalize_castling_uci(fen_w, "e1h1"), "e1g1")
        self.assertEqual(normalize_castling_uci(fen_w, "e1a1"), "e1c1")
        res = _normalize_lc0_result(fen_w, {"bestmove": "e1h1", "pv": ["e1h1"], "policy": {"e1h1": 0.6}, "top_moves": [{"uci": "e1h1", "win_stm": 52.0}]})
        self.assertEqual(res["bestmove"], "e1g1")
        self.assertEqual(res["pv"], ["e1g1"])
        self.assertIn("e1g1", res["policy"])
        self.assertEqual(res["top_moves"][0]["uci"], "e1g1")

    def test_band4_2500_profile_and_twic_headers(self) -> None:
        b4 = BAND_PROFILES["b4"]
        self.assertEqual(b4.delta_max_win_pct, 0.5)
        self.assertEqual(b4.sparse_fallback, "lc0_policy_sf_softmax")
        self.assertNotIn("maia", b4.sparse_fallback.lower())
        self.assertIn("otb_2400", b4.source)
        self.assertNotIn("rapid", b4.source)
        self.assertEqual(b4.lc0_tiebreak_nodes, 25000)
        self.assertIn("Mozilla/5.0", TWIC_HEADERS["User-Agent"])

    def test_starter_repertoires_present_and_budget_500(self) -> None:
        for key in (
            "white-e4-compact",
            "black-e5-two-knights-berlin",
            "black-d4-nimzo-qgd-ragozin",
        ):
            self.assertIn(key, REPERTOIRE_SPECS)
            self.assertEqual(REPERTOIRE_SPECS[key].budget, 500)
        berlin = build_black_e5_spec("berlin", budget=500)
        self.assertEqual(berlin.spanish_choice, "berlin")
        self.assertIn(("e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6"), berlin.locked_spines)

    def test_eval_cache_resumable_jsonl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "eval_cache.jsonl"
            c1 = EvalCache(p, flush_every=1)
            c1.put("fen1|sf|d=25", [{"uci": "e2e4", "win_stm": 52.1}])
            c1.close()

            # Simulate trailing partial line from abrupt Colab disconnect
            with p.open("a", encoding="utf-8") as fh:
                fh.write('{"k":"broken","v":')

            c2 = EvalCache(p)
            self.assertEqual(len(c2), 1)
            self.assertEqual(c2.get("fen1|sf|d=25")[0]["uci"], "e2e4")
            c2.close()

    def test_only_move_pressure_optimizer_and_soundness_lock(self) -> None:
        b4 = BAND_PROFILES["b4"]
        candidates = [
            {"uci": "e2e4", "win_stm": 52.0, "cp": 22},   # Flat line
            {"uci": "d2d4", "win_stm": 51.7, "cp": 18},   # Sound (delta 0.3 <= 0.5) with steep cliff!
            {"uci": "f2f4", "win_stm": 50.8, "cp": 9},    # Unsound at 2500+ (delta 1.2 > 0.5)
        ]
        reply_stats = {
            "e2e4": {"practical_ev": 52.0, "only_move_cliff": 0.2, "probs": {"e7e5": 0.5, "c7c5": 0.5}},
            "d2d4": {"practical_ev": 51.7, "only_move_cliff": 4.0, "probs": {"d7d5": 0.8, "g8f6": 0.2}},
            "f2f4": {"practical_ev": 55.0, "only_move_cliff": 9.0, "probs": {"e7e5": 1.0}},
        }
        chosen, alts, warnings = select_best_player_move(candidates, b4, reply_stats_by_move=reply_stats)
        self.assertEqual(chosen["uci"], "d2d4")
        self.assertEqual([a["uci"] for a in alts], ["e2e4"])
        self.assertEqual(warnings, [])

        # Locking an unsound move must warn and keep the sound move.
        chosen2, _, warnings2 = select_best_player_move(
            candidates, b4, reply_stats_by_move=reply_stats, locked_uci="f2f4"
        )
        self.assertEqual(chosen2["uci"], "d2d4")
        self.assertEqual(len(warnings2), 1)

    def test_freq_table_blend_and_binary_export(self) -> None:
        key = normalize_fen("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1")
        otb = PositionFreqTable("b4_otb")
        for _ in range(8):
            otb.add_move(key, "d2d4", 1)
        for _ in range(2):
            otb.add_move(key, "e2e4", 1)

        blitz = PositionFreqTable("b4_blitz")
        for _ in range(200):
            blitz.add_move(key, "e2e4", 1)
        for _ in range(50):
            blitz.add_move(key, "d2d4", 1)

        blended = blend_tables(otb, blitz, primary_weight=0.65, secondary_weight=0.35)
        probs = blended.get_probs(key)
        # OTB 65% dominates despite 25x fewer raw games!
        self.assertGreater(probs["d2d4"], probs["e2e4"])
        self.assertEqual(fnv1a_64("test"), fnv1a_64("test"))

        with tempfile.TemporaryDirectory() as tmp:
            bp = Path(tmp) / "human-b4.bin"
            n = blended.save_binary(bp, min_games=10)
            self.assertEqual(n, 1)
            self.assertEqual(bp.read_bytes()[:4], b"EGUF")

    def test_parse_lc0_verbose_move_line(self) -> None:
        line_pos = "info string e2e4  (332 ) N:    4211 (+12) (P: 21.45%) (WL:  0.04231) (D: 0.812) (M: 42.1) (Q:  0.04231) (U: 0.004)"
        self.assertEqual(parse_lc0_verbose_move_line(line_pos), ("e2e4", 4211, 0.2145, 0.04231))

        line_neg = "info string h7h5  (12  ) N:      18 (+0 ) (P:  0.32%) (WL: -0.28410) (D: 0.510) (M: 31.2) (Q: -0.28410)"
        self.assertEqual(parse_lc0_verbose_move_line(line_neg), ("h7h5", 18, 0.0032, -0.28410))

        # Unvisited moves have WL: -.----- and a placeholder FPU Q: — MUST return q_val=None!
        line_unvisited = "info string a2a4  (1   ) N:       0 (+0 ) (P:  1.10%) (WL: -.-----) (D: -.---) (M: -.--) (Q: -0.15200)"
        self.assertEqual(parse_lc0_verbose_move_line(line_unvisited), ("a2a4", 0, 0.011, None))

        # Non-move info string lines must be ignored cleanly.
        self.assertIsNone(parse_lc0_verbose_move_line("info string Creating backend [cuda-fp16]..."))
        self.assertEqual(sf_line_win_pct({"cp": 0, "mate": None}), 50.0)
        self.assertEqual(sf_line_win_pct({"cp": 9990, "mate": 2}), 99.9)

    def test_merge_oracle_candidates_rejects_unverified_blunder_and_scale_offset(self) -> None:
        import scripts.openings.engines as eng_mod

        b4 = BAND_PROFILES["b4"]
        if eng_mod.chess is None:
            # Fallback check on select_best_player_move sf_delta floor without python-chess
            cands = [
                {"uci": "d7d5", "win_stm": 50.2, "sf_delta": 0.0, "cp": 2},
                {"uci": "f6h5", "win_stm": 50.1, "sf_delta": 18.0, "cp": -350},
            ]
            chosen, alts, _ = select_best_player_move(cands, b4)
            self.assertEqual(chosen["uci"], "d7d5")
            self.assertEqual(alts, [])
            return

        # Real Fried Liver position after 1.e4 e5 2.Nf3 Nc6 3.Bc4 Nf6 4.Ng5 — Black to move.
        fen = "r1bqkb1r/pppp1ppp/2n2n2/4p1N1/2B1P3/8/PPPP1PPP/RNBQK2R b KQkq - 5 4"

        class FakeSF:
            num_workers = 1

            def analyze_multipv(self, f, depth=22, multipv=5):
                return [
                    {"uci": "d7d5", "pv": ["d7d5", "e4d5", "c6a5"], "cp": 10, "mate": None, "win_stm": cp_to_win_pct(10)},
                    {"uci": "f8c5", "pv": ["f8c5", "g5f7", "c5f2"], "cp": -30, "mate": None, "win_stm": cp_to_win_pct(-30)},
                ]

            def verify_move(self, child_fen, depth=18):
                # Pushing 4...Nh5?? hands White a crushing advantage (+350 cp => Black -350 cp)
                return {"uci": "g5f7", "pv": ["g5f7", "d8h4", "e1g1"], "cp": 350, "mate": None, "win_stm": cp_to_win_pct(350)}

        class FakeLc0:
            def analyze(self, f, nodes=10000):
                # Simulate a +7% global WDL offset AND a hallucinated Nh5 bestmove + unvisited blunder.
                return {
                    "bestmove": "f6h5",
                    "pv": ["f6h5"],
                    "win_stm": 57.0,
                    "policy": {"d7d5": 0.4, "f6h5": 0.2, "a7a6": 0.01},
                    "top_moves": [
                        {"uci": "f6h5", "visits": 400, "policy": 0.2, "win_stm": 57.5},
                        {"uci": "d7d5", "visits": 380, "policy": 0.4, "win_stm": 57.3},
                    ],
                }

        comp = OpeningCompiler(b4, {}, FakeSF(), FakeLc0())
        candidates, _ = comp._merge_oracle_candidates(fen, locked_uci="d7d5")
        ucis = {c["uci"] for c in candidates}
        self.assertNotIn("a7a6", ucis)  # unvisited move never enters candidates
        nh5 = next(c for c in candidates if c["uci"] == "f6h5")
        self.assertEqual(nh5["cp"], -350)
        self.assertGreater(nh5["sf_delta"], 20.0)

        chosen, alts, _ = select_best_player_move(candidates, b4, locked_uci="d7d5")
        self.assertEqual(chosen["uci"], "d7d5")
        self.assertFalse(any(a["uci"] == "f6h5" for a in alts))

    def test_validator_catches_short_pv_sf_delta_losing_cp_and_blunder_plunge(self) -> None:
        # 1. Short PV (< 2 plies) on non-terminal node
        short_pv = _make_valid_rep()
        short_pv["nodes"]["start w KQkq"]["best"]["pv"] = ["e2e4"]
        errs_pv = validate_repertoire(short_pv, strict_delta=0.5)
        self.assertTrue(any("short PV" in e for e in errs_pv))

        # 2. SF-sound disagreement passes; extreme deltaWin or unsound sfDeltaWin fails
        ok_disagree = _make_valid_rep()
        ok_disagree["nodes"]["start w KQkq"]["best"]["sfDeltaWin"] = 0.0
        ok_disagree["nodes"]["start w KQkq"]["best"]["deltaWin"] = 2.3
        self.assertEqual(validate_repertoire(ok_disagree, strict_delta=0.5), [])

        bad_extreme = _make_valid_rep()
        bad_extreme["nodes"]["start w KQkq"]["best"]["sfDeltaWin"] = 0.0
        bad_extreme["nodes"]["start w KQkq"]["best"]["deltaWin"] = 5.5
        self.assertTrue(any("max_disagree" in e for e in validate_repertoire(bad_extreme, strict_delta=0.5)))

        bad_sf = _make_valid_rep()
        bad_sf["nodes"]["start w KQkq"]["best"]["sfDeltaWin"] = 0.6
        bad_sf["nodes"]["start w KQkq"]["best"]["deltaWin"] = 0.2
        errs_sf = validate_repertoire(bad_sf, strict_delta=0.5)
        self.assertTrue(any("sfDeltaWin" in e for e in errs_sf))

        # 3. Losing eval (cp <= -200)
        bad_cp = _make_valid_rep()
        bad_cp["nodes"]["start w KQkq"]["best"]["cp"] = -250
        errs_cp = validate_repertoire(bad_cp, strict_delta=0.5)
        self.assertTrue(any("losing eval" in e for e in errs_cp))

        # 4. Minimax blunder plunge (parent cp >= -50 -> child cp <= -150)
        plunge = _make_valid_rep()
        plunge["nodes"]["start w KQkq"]["best"]["cp"] = 15
        plunge["nodes"]["after_e4 b KQkq"]["children"] = {"e7e5": "after_e5 w KQkq"}
        plunge["nodes"]["after_e4 b KQkq"]["cards"].pop("e7e5")
        plunge["nodes"]["after_e5 w KQkq"] = {
            "kind": "player",
            "fen": "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
            "ply": 2,
            "reach": {"b4": 0.5},
            "best": {"uci": "g1f3", "cp": -180, "winStm": 34.0, "deltaWin": 0.0, "sfDeltaWin": 0.0, "pv": ["g1f3", "b8c6"]},
            "alts": [],
            "next": None,
        }
        errs_p = validate_repertoire(plunge, strict_delta=0.5)
        self.assertTrue(any("Blunder plunge" in e for e in errs_p))

    def test_validator_catches_delta_cycle_and_size(self) -> None:
        # 1. Legacy soundness violation (> 0.5% without sfDeltaWin)
        bad_delta = _make_valid_rep()
        bad_delta["nodes"]["start w KQkq"]["best"].pop("sfDeltaWin", None)
        bad_delta["nodes"]["start w KQkq"]["best"]["deltaWin"] = 0.9
        errs = validate_repertoire(bad_delta, strict_delta=0.5)
        self.assertTrue(any("exceeds strict_delta" in e for e in errs))

        # 2. Cycle violation
        bad_cycle = _make_valid_rep()
        bad_cycle["nodes"]["after_e4 b KQkq"]["children"] = {"e7e5": "start w KQkq"}
        bad_cycle["nodes"]["after_e4 b KQkq"]["cards"].pop("e7e5")
        errs_c = validate_repertoire(bad_cycle, strict_delta=0.5)
        self.assertTrue(any("cycle" in e.lower() for e in errs_c))

        # 3. Payload size violation
        errs_s = validate_repertoire(_make_valid_rep(), strict_delta=0.5, max_raw_bytes=50)
        self.assertTrue(any("too large" in e.lower() for e in errs_s))

    def test_compiler_enforces_strict_ply_acyclic_cleanup(self) -> None:
        src = (OPENINGS_DIR / "compiler.py").read_text(encoding="utf-8")
        self.assertIn('int(nodes[nxt].get("ply", 0)) <= src_ply', src)
        self.assertIn('int(nodes[ck].get("ply", 0)) > src_ply', src)

    def test_notebooks_are_valid_nbformat_v4_and_parseable_python(self) -> None:
        for nb_name in ("build_freq_tables_colab.ipynb", "compile_openings_colab.ipynb"):
            nb_path = OPENINGS_DIR / nb_name
            self.assertTrue(nb_path.exists(), f"Missing {nb_path}")
            nb = json.loads(nb_path.read_text(encoding="utf-8"))
            self.assertEqual(nb["nbformat"], 4)
            self.assertGreaterEqual(len(nb["cells"]), 4)
            for idx, cell in enumerate(nb["cells"]):
                if cell["cell_type"] != "code":
                    continue
                src = "".join(cell["source"])
                # Replace Colab `!` shell magics with `pass` at the same indent before AST check
                py_lines = [
                    (ln[: len(ln) - len(ln.lstrip())] + "pass") if ln.lstrip().startswith("!") else ln
                    for ln in src.splitlines()
                ]
                ast.parse("\n".join(py_lines), filename=f"{nb_name}:cell{idx}")


if __name__ == "__main__":
    unittest.main()
