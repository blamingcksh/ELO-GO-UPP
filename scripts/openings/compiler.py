"""Best-first DAG Opening Compiler for 2500+ Master/GM repertoires (Colab Pro A100)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import heapq
import math
import time
from typing import Any, Dict, List, Optional, Set, Tuple

try:
    import chess  # type: ignore
except ImportError:  # pragma: no cover
    chess = None  # type: ignore

from . import OPENING_SCHEMA_VERSION
from .config import BAND_PROFILES, TAG_CODES, BandId, BandProfile, RepertoireSpec
from .engines import Lc0Oracle, Maia2Oracle, StockfishOracle, normalize_castling_uci, normalize_fen, sf_line_win_pct
from .freq_builder import PositionFreqTable

BAND_IDS: Tuple[BandId, ...] = ("b1", "b2", "b3", "b4")


def _entropy(probs: Dict[str, float]) -> float:
    h = 0.0
    for p in probs.values():
        if p > 1e-9:
            h -= p * math.log(p)
    return h


def select_best_player_move(
    candidates: List[Dict[str, Any]],
    profile: BandProfile,
    reply_stats_by_move: Optional[Dict[str, Dict[str, Any]]] = None,
    transposes_by_move: Optional[Dict[str, bool]] = None,
    struct_fit_by_move: Optional[Dict[str, float]] = None,
    locked_uci: Optional[str] = None,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]], List[str]]:
    """Pure Band-aware move optimizer shared by the compiler and unit tests.

    Filters strictly to `delta_win <= profile.delta_max_win_pct` (0.5% for Band 4 2500+),
    then maximizes:
      practical_ev + only_move_alpha * cliff - memory_lambda * exp(H) + tau * transposes + sigma * struct_fit
    """
    if not candidates:
        raise ValueError("No candidate moves provided")

    warnings: List[str] = []
    best_win = max(float(c["win_stm"]) for c in candidates)

    scored_all: List[Dict[str, Any]] = []
    for c in candidates:
        uci = str(c["uci"])
        win = float(c["win_stm"])
        delta = max(0.0, best_win - win)
        sf_delta = max(0.0, float(c.get("sf_delta", 0.0)))
        row = {
            **c,
            "uci": uci,
            "win_stm": round(win, 3),
            "deltaWin": round(delta, 3),
            "sfDeltaWin": round(sf_delta, 3),
        }
        scored_all.append(row)

    sound = [
        c for c in scored_all
        if c["deltaWin"] <= profile.delta_max_win_pct + 1e-9
        and c["sfDeltaWin"] <= profile.delta_max_win_pct + 1e-9
    ]
    if not sound:
        sound = [min(scored_all, key=lambda r: (r["sfDeltaWin"], r["deltaWin"], -r["win_stm"]))]

    reply_stats_by_move = reply_stats_by_move or {}
    transposes_by_move = transposes_by_move or {}
    struct_fit_by_move = struct_fit_by_move or {}

    def objective(c: Dict[str, Any]) -> float:
        uci = c["uci"]
        rs = reply_stats_by_move.get(uci, {})
        practical_ev = float(rs.get("practical_ev", c["win_stm"]))
        # Only-move pressure: gap between opponent's best and 2nd-best reply (win% cliff)
        only_move_cliff = max(0.0, float(rs.get("only_move_cliff", 0.0)))
        probs = rs.get("probs", {}) or {}
        mem_cost = math.exp(_entropy(probs)) if probs else 1.0
        trans_bonus = 1.0 if transposes_by_move.get(uci) else 0.0
        struct_fit = float(struct_fit_by_move.get(uci, 0.0))
        return (
            practical_ev
            + profile.only_move_alpha * only_move_cliff
            - profile.memory_lambda * mem_cost
            + profile.transposition_tau * trans_bonus
            + profile.structure_sigma * struct_fit
        )

    for c in sound:
        c["optScore"] = round(objective(c), 4)

    sound.sort(key=lambda r: r["optScore"], reverse=True)
    chosen = sound[0]

    if locked_uci:
        hit_sound = next((c for c in sound if c["uci"] == locked_uci), None)
        if hit_sound is not None:
            chosen = hit_sound
        else:
            hit_any = next((c for c in scored_all if c["uci"] == locked_uci), None)
            if hit_any is not None:
                warnings.append(
                    f"Locked move {locked_uci} has deltaWin={hit_any['deltaWin']:.2f}% "
                    f"(sfDeltaWin={hit_any['sfDeltaWin']:.2f}%) "
                    f"> {profile.delta_max_win_pct}% — keeping sound move {chosen['uci']}"
                )

    alt_limit = max(profile.delta_max_win_pct, profile.alt_max_win_pct)
    alts = [
        {"uci": c["uci"], "deltaWin": c["deltaWin"], "cp": c.get("cp", 0)}
        for c in scored_all
        if c["uci"] != chosen["uci"]
        and c["deltaWin"] <= alt_limit + 1e-9
        and c["sfDeltaWin"] <= alt_limit + 1e-9
    ]
    alts.sort(key=lambda a: a["deltaWin"])
    return chosen, alts, warnings


def _pawn_structure_key(board: "chess.Board") -> str:
    w_pawns = sorted(chess.square_name(sq) for sq in board.pieces(chess.PAWN, chess.WHITE))
    b_pawns = sorted(chess.square_name(sq) for sq in board.pieces(chess.PAWN, chess.BLACK))
    return f"{''.join(w_pawns)}|{''.join(b_pawns)}"


def _classify_deviation_tag(board: "chess.Board", move_uci: str, delta_win: float) -> int:
    """Assigns a compact TAG_CODES int for an off-tree opponent move."""
    mv = chess.Move.from_uci(move_uci)
    piece = board.piece_at(mv.from_square)
    is_capture = board.is_capture(mv)
    ply = board.ply()

    if delta_win >= 12.0:
        return TAG_CODES["HANGS_MATERIAL"]
    if piece and piece.piece_type == chess.QUEEN and ply <= 8:
        return TAG_CODES["EARLY_QUEEN"]
    if is_capture and piece and piece.piece_type == chess.PAWN and ply <= 10 and delta_win >= 3.0:
        return TAG_CODES["GAMBIT"]
    if is_capture and board.piece_at(mv.to_square) and board.piece_at(mv.to_square).piece_type == chess.PAWN and delta_win >= 2.5:
        return TAG_CODES["PAWN_GRAB"]
    if piece and piece.piece_type in (chess.BISHOP, chess.KNIGHT, chess.PAWN) and chess.square_rank(mv.to_square) in (3, 4) and delta_win >= 3.0:
        return TAG_CODES["PREMATURE_ATTACK"]
    if delta_win >= 2.0:
        return TAG_CODES["PASSIVE"]
    return TAG_CODES["OFFBEAT_SOUND"]


def _build_locked_move_map(spec: RepertoireSpec) -> Dict[str, str]:
    """Compiles SAN spines into `norm_fen -> forced_uci` for player turns."""
    out: Dict[str, str] = {}
    target_turn = chess.WHITE if spec.color == "w" else chess.BLACK
    for spine in spec.locked_spines:
        board = chess.Board()
        for san in spine:
            mv = board.parse_san(san)
            if board.turn == target_turn:
                out[normalize_fen(board.fen())] = mv.uci()
            board.push(mv)
    return out


def compute_efd_and_curve(
    root_key: str,
    nodes: Dict[str, Any],
    band_id: BandId,
    max_full_moves: int = 12,
) -> Dict[str, Any]:
    """Exact DP computation of Expected Flawless Depth (EFD) and coverage curve for `band_id`."""
    memo_efd: Dict[str, float] = {}
    memo_reach: Dict[str, float] = {root_key: 1.0}

    # BFS/topological reach accumulation in ply order
    ordered = sorted(nodes.keys(), key=lambda k: nodes[k].get("ply", 0))
    for k in ordered:
        r = memo_reach.get(k, 0.0)
        if r <= 0:
            continue
        node = nodes[k]
        if node.get("kind") == "player":
            nxt = node.get("next")
            if nxt in nodes:
                memo_reach[nxt] = memo_reach.get(nxt, 0.0) + r
        else:
            children = node.get("children", {}) or {}
            pmap = (node.get("probs", {}) or {}).get(band_id, {}) or {}
            for mu, child_k in children.items():
                if child_k in nodes:
                    p = float(pmap.get(mu, 0.0))
                    if p > 0:
                        memo_reach[child_k] = memo_reach.get(child_k, 0.0) + r * p

    # Reverse-ply DP for EFD (expected number of prepared player moves)
    for k in reversed(ordered):
        node = nodes[k]
        if node.get("kind") == "player":
            nxt = node.get("next")
            memo_efd[k] = 1.0 + (memo_efd.get(nxt, 0.0) if nxt in nodes else 0.0)
        else:
            children = node.get("children", {}) or {}
            pmap = (node.get("probs", {}) or {}).get(band_id, {}) or {}
            exp = 0.0
            for mu, child_k in children.items():
                if child_k in nodes:
                    exp += float(pmap.get(mu, 0.0)) * memo_efd.get(child_k, 0.0)
            memo_efd[k] = exp

    curve: Dict[str, float] = {}
    for mv in (4, 6, 8, 10, 12):
        if mv > max_full_moves:
            continue
        target_ply_lo = (mv - 1) * 2
        target_ply_hi = mv * 2 - 1
        mass = sum(
            r for k, r in memo_reach.items()
            if nodes[k].get("kind") == "player"
            and target_ply_lo <= nodes[k].get("ply", -1) <= target_ply_hi
        )
        curve[f"m{mv}"] = round(min(1.0, mass) * 100.0, 1)

    return {
        "efd": round(memo_efd.get(root_key, 0.0), 2),
        "coverageCurve": curve,
    }


def _build_explanation(board: "chess.Board", chosen_uci: str, pv: List[str], threat_info: Dict[str, Any]) -> str:
    mv = chess.Move.from_uci(chosen_uci)
    san = board.san(mv)
    piece = board.piece_at(mv.from_square)
    parts: List[str] = []

    if board.is_castling(mv):
        parts.append(f"{san} secures king safety and activates the rook.")
    elif board.is_capture(mv):
        parts.append(f"{san} simplifies or wins key central/tactical material.")
    elif piece and piece.piece_type == chess.PAWN and chess.square_file(mv.to_square) in (2, 3, 4, 5):
        parts.append(f"{san} stakes a claim in the center and prepares piece play.")
    elif piece and piece.piece_type in (chess.KNIGHT, chess.BISHOP):
        parts.append(f"{san} develops actively toward key central squares.")
    else:
        parts.append(f"{san} maintains sound GM-grade structure and coordination.")

    t_uci = threat_info.get("threat_uci", "")
    t_win = float(threat_info.get("threat_win_opp", 50.0))
    if t_uci and t_win >= 57.0:
        try:
            t_san = board.copy()
            t_san.push(chess.Move.null())
            if chess.Move.from_uci(t_uci) in t_san.legal_moves:
                parts.append(f"Neutralizes threat …{t_san.san(chess.Move.from_uci(t_uci))}.")
        except Exception:
            pass
    elif len(pv) >= 3:
        parts.append(f"Follow-up aims for solid play through {len(pv)} plies.")

    return " ".join(parts)


class OpeningCompiler:
    """Compiles a GM-sound, transposition-merged opening DAG using Colab Pro A100 oracles."""

    def __init__(
        self,
        profile: BandProfile,
        freq_tables: Dict[BandId, PositionFreqTable],
        sf_oracle: StockfishOracle,
        lc0_oracle: Lc0Oracle,
        maia_oracle: Optional[Maia2Oracle] = None,
    ) -> None:
        if chess is None:
            raise RuntimeError("python-chess is required for OpeningCompiler")
        self.profile = profile
        self.freq_tables = freq_tables
        self.sf = sf_oracle
        self.lc0 = lc0_oracle
        self.maia = maia_oracle
        self.timings: Dict[str, float] = {
            "sf_main": 0.0,
            "lc0_main": 0.0,
            "lc0_tiebreak": 0.0,
            "lc0_screen_1node": 0.0,
            "card_deep": 0.0,
            "threat_probe": 0.0,
        }
        self.counts: Dict[str, int] = {
            "player_nodes": 0,
            "opponent_nodes": 0,
            "cards_screened": 0,
            "cards_deep": 0,
            "tiebreaks": 0,
        }

    def _band_probs(
        self,
        board: "chess.Board",
        band_id: BandId,
        sf_lines: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, float]:
        fen = board.fen()
        norm = normalize_fen(fen)
        legal = {m.uci() for m in board.legal_moves}
        if not legal:
            return {}

        tbl = self.freq_tables.get(band_id)
        min_g = BAND_PROFILES[band_id].min_games_for_freq
        if tbl is not None:
            raw = tbl.get_probs(norm, min_games=min_g)
            filtered = {u: p for u, p in raw.items() if u in legal}
            if filtered:
                s = sum(filtered.values())
                return {u: round(p / s, 5) for u, p in filtered.items()}

        # Sparse-node fallback:
        # Band 4 (2500+): Lc0 BT4 policy + SF MultiPV softmax (NEVER Maia-2!)
        if band_id == "b4":
            t0 = time.perf_counter()
            pred = self.lc0.predict_2500_moves(fen, sf_lines=sf_lines)
            self.timings["lc0_screen_1node"] += time.perf_counter() - t0
            filtered = {u: p for u, p in pred.items() if u in legal}
            if filtered:
                s = sum(filtered.values())
                return {u: round(p / s, 5) for u, p in filtered.items()}
        elif self.maia is not None and self.maia.enabled and board.ply() >= 10:
            mid_elo = (BAND_PROFILES[band_id].elo_min + BAND_PROFILES[band_id].elo_max) // 2
            pred = self.maia.predict(fen, mid_elo, board.ply())
            filtered = {u: p for u, p in pred.items() if u in legal}
            if filtered:
                s = sum(filtered.values())
                return {u: round(p / s, 5) for u, p in filtered.items()}

        # Final fallback: Lc0 BT4 1-node policy
        t0 = time.perf_counter()
        screen = self.lc0.screen_1node(fen)
        self.timings["lc0_screen_1node"] += time.perf_counter() - t0
        pol = {u: float(p) for u, p in (screen.get("policy") or {}).items() if u in legal and p > 0}
        if pol:
            s = sum(pol.values())
            return {u: round(p / s, 5) for u, p in pol.items()}
        u_prob = round(1.0 / len(legal), 5)
        return {u: u_prob for u in sorted(legal)}

    def _merge_oracle_candidates(
        self,
        fen: str,
        locked_uci: Optional[str] = None,
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        # Overlap CPU Stockfish MultiPV and A100 GPU Lc0 BT4 search concurrently.
        def _run_sf():
            t0 = time.perf_counter()
            res = self.sf.analyze_multipv(
                fen,
                depth=self.profile.sf_depth,
                multipv=self.profile.sf_multipv,
            )
            return res, time.perf_counter() - t0

        def _run_lc0():
            t1 = time.perf_counter()
            res = self.lc0.analyze(fen, nodes=self.profile.lc0_nodes)
            return res, time.perf_counter() - t1

        with ThreadPoolExecutor(max_workers=2) as pool:
            sf_fut = pool.submit(_run_sf)
            lc0_fut = pool.submit(_run_lc0)
            sf_lines, sf_dt = sf_fut.result()
            lc0_res, lc0_dt = lc0_fut.result()

        self.timings["sf_main"] += sf_dt
        self.timings["lc0_main"] += lc0_dt

        by_uci: Dict[str, Dict[str, Any]] = {}
        for l in sf_lines:
            u = str(l["uci"])
            sfw = sf_line_win_pct(l)
            by_uci[u] = {
                "uci": u,
                "pv": list(l.get("pv") or [u]),
                "cp": int(l.get("cp", 0)),
                "mate": l.get("mate"),
                "sf_win": sfw,
                "lc0_win": None,
                "sf_delta": 0.0,
                "win_stm": sfw,
            }

        board_for_norm = chess.Board(fen)
        lc0_top_map: Dict[str, float] = {}
        for m in lc0_res.get("top_moves", []) or []:
            u = normalize_castling_uci(board_for_norm, str(m["uci"]))
            lc0_top_map[u] = float(m["win_stm"])

        def _ensure_sf_verified(extra_uci: Optional[str]) -> None:
            if not extra_uci or extra_uci in by_uci:
                return
            try:
                mv_obj = chess.Move.from_uci(extra_uci)
                if mv_obj not in board_for_norm.legal_moves:
                    return
            except Exception:
                return
            b2 = board_for_norm.copy()
            b2.push_uci(extra_uci)
            if b2.is_checkmate():
                my_cp, my_mate, my_sfw, pv = 9990, 1, 99.9, [extra_uci]
            elif b2.is_game_over():
                my_cp, my_mate, my_sfw, pv = 0, None, 50.0, [extra_uci]
            else:
                t_v = time.perf_counter()
                opp = self.sf.verify_move(b2.fen(), depth=max(18, self.profile.sf_depth - 2))
                self.timings["sf_main"] += time.perf_counter() - t_v
                my_cp = -int(opp.get("cp", 0))
                opp_mate = opp.get("mate")
                my_mate = -int(opp_mate) if isinstance(opp_mate, int) and opp_mate != 0 else None
                my_sfw = round(100.0 - sf_line_win_pct(opp), 3)
                pv = [extra_uci] + list(opp.get("pv") or [])[:7]
            by_uci[extra_uci] = {
                "uci": extra_uci,
                "pv": pv,
                "cp": my_cp,
                "mate": my_mate,
                "sf_win": my_sfw,
                "lc0_win": None,
                "sf_delta": 0.0,
                "win_stm": my_sfw,
            }

        # Only ever admit Lc0's visited bestmove or an explicit locked spine after real SF verification.
        bm = normalize_castling_uci(board_for_norm, str(lc0_res.get("bestmove", "")))
        if bm and bm in lc0_top_map:
            _ensure_sf_verified(bm)
        if locked_uci:
            _ensure_sf_verified(locked_uci)

        for u, lw in lc0_top_map.items():
            if u in by_uci:
                by_uci[u]["lc0_win"] = lw

        if not by_uci:
            return [], sf_lines

        def _score_relative(sf_weight: float, lc0_weight: float) -> List[Dict[str, Any]]:
            best_sf_win = max(float(c["sf_win"]) for c in by_uci.values())
            lc0_present = [float(c["lc0_win"]) for c in by_uci.values() if c["lc0_win"] is not None]
            best_lc0_win = max(lc0_present) if lc0_present else None
            for c in by_uci.values():
                sf_delta = max(0.0, best_sf_win - float(c["sf_win"]))
                c["sf_delta"] = round(sf_delta, 3)
                if best_lc0_win is not None and c["lc0_win"] is not None:
                    lc0_delta = max(0.0, best_lc0_win - float(c["lc0_win"]))
                    c["lc0_delta"] = round(lc0_delta, 3)
                    combined_delta = sf_weight * sf_delta + lc0_weight * lc0_delta
                else:
                    c["lc0_delta"] = None
                    combined_delta = sf_delta + (0.15 if best_lc0_win is not None else 0.0)
                c["win_stm"] = round(best_sf_win - combined_delta, 3)
            return sorted(by_uci.values(), key=lambda r: (r["win_stm"], -r["sf_delta"]), reverse=True)

        candidates = _score_relative(0.55, 0.45)

        # Escalate to 25k-node Lc0 ONLY when >= 2 Stockfish-sound candidates are close.
        sf_sound = sorted(
            [c for c in candidates if c["sf_delta"] <= self.profile.delta_max_win_pct + 1e-9],
            key=lambda r: r["sf_win"],
            reverse=True,
        )
        if len(sf_sound) >= 2 and (sf_sound[0]["sf_win"] - sf_sound[1]["sf_win"]) <= self.profile.tiebreak_gap_win_pct:
            t2 = time.perf_counter()
            tb = self.lc0.analyze(fen, nodes=self.profile.lc0_tiebreak_nodes)
            self.timings["lc0_tiebreak"] += time.perf_counter() - t2
            self.counts["tiebreaks"] += 1
            tb_map = {
                normalize_castling_uci(board_for_norm, str(m["uci"])): float(m["win_stm"])
                for m in (tb.get("top_moves") or [])
            }
            for c in candidates:
                if c["uci"] in tb_map:
                    c["lc0_win"] = tb_map[c["uci"]]
            candidates = _score_relative(0.45, 0.55)

        return candidates, sf_lines

    def _build_response_cards(
        self,
        board: "chess.Board",
        skipped_moves: List[str],
        probs_by_band: Dict[BandId, Dict[str, float]],
    ) -> Dict[str, List[Any]]:
        """2-stage screening for off-tree legal moves + priority club deviation coverage."""
        if not skipped_moves:
            return {}

        # Stage 1: ultra-fast 1-node Lc0 BT4 policy+value screen of the parent + child.
        t0 = time.perf_counter()
        parent_screen = self.lc0.screen_1node(board.fen())
        parent_opp_win = float(parent_screen.get("win_stm", 50.0))
        self.timings["lc0_screen_1node"] += time.perf_counter() - t0

        cards: Dict[str, List[Any]] = {}
        deep_queue: List[Tuple[str, "chess.Board", str, bool, float, str, List[str]]] = []

        for uci in skipped_moves:
            self.counts["cards_screened"] += 1
            b2 = board.copy()
            b2.push_uci(uci)
            if b2.is_game_over():
                cards[uci] = ["", 0, TAG_CODES["OFFBEAT_SOUND"], ""]
                continue

            child_fen = b2.fen()
            t1 = time.perf_counter()
            c_screen = self.lc0.screen_1node(child_fen)
            self.timings["lc0_screen_1node"] += time.perf_counter() - t1

            child_you_win = float(c_screen.get("win_stm", 50.0))
            opp_win_after = 100.0 - child_you_win
            approx_drop = max(0.0, parent_opp_win - opp_win_after)

            # High-frequency Band 1-2 club deviations ALWAYS get deep tactical verification.
            club_prob = max(
                float(probs_by_band.get("b1", {}).get(uci, 0.0)),
                float(probs_by_band.get("b2", {}).get(uci, 0.0)),
            )
            is_priority_club = club_prob >= 0.02
            is_non_trivial = is_priority_club or approx_drop < 12.0

            reply_uci = c_screen.get("bestmove") or ""
            pv_list = c_screen.get("pv", []) or ([reply_uci] if reply_uci else [])

            if is_non_trivial:
                deep_queue.append((uci, b2, child_fen, is_priority_club, approx_drop, reply_uci, pv_list))
            else:
                if not reply_uci or chess.Move.from_uci(reply_uci) not in b2.legal_moves:
                    first_legal = next(iter(b2.legal_moves)).uci()
                    reply_uci = first_legal
                    pv_list = [first_legal]
                tag_code = _classify_deviation_tag(board, uci, approx_drop)
                cards[uci] = [
                    reply_uci,
                    round(approx_drop * 10),
                    tag_code,
                    " ".join(pv_list[:5]),
                ]

        # Stage 2: run deep same-engine Stockfish checks in parallel across the SF worker pool.
        if deep_queue:
            deep_workers = max(1, int(getattr(self.sf, "num_workers", 1)))
            parent_sf = self.sf.verify_move(board.fen(), depth=14)
            parent_sf_opp_win = sf_line_win_pct(parent_sf)

            def _verify_one(item):
                uci, b2, child_fen, is_priority_club, approx_drop, reply_uci, pv_list = item
                sf_depth = self.profile.response_deep_sf_depth if is_priority_club else max(12, self.profile.response_deep_sf_depth - 2)
                sf_chk = self.sf.verify_move(child_fen, depth=sf_depth)
                if is_priority_club:
                    lc0_nodes = self.profile.response_deep_lc0_nodes
                    self.lc0.analyze(child_fen, nodes=lc0_nodes)
                delta_win = approx_drop
                if sf_chk.get("uci"):
                    reply_uci = sf_chk["uci"]
                    pv_list = sf_chk.get("pv", [reply_uci])[:5]
                    sf_you_win = sf_line_win_pct(sf_chk)
                    delta_win = max(0.0, parent_sf_opp_win - (100.0 - sf_you_win))
                if not reply_uci or chess.Move.from_uci(reply_uci) not in b2.legal_moves:
                    first_legal = next(iter(b2.legal_moves)).uci()
                    reply_uci = first_legal
                    pv_list = [first_legal]
                tag_code = _classify_deviation_tag(board, uci, delta_win)
                return uci, [reply_uci, round(delta_win * 10), tag_code, " ".join(pv_list[:5])]

            t2 = time.perf_counter()
            if deep_workers > 1 and len(deep_queue) > 1:
                with ThreadPoolExecutor(max_workers=deep_workers) as pool:
                    for uci, card in pool.map(_verify_one, deep_queue):
                        cards[uci] = card
            else:
                for item in deep_queue:
                    uci, card = _verify_one(item)
                    cards[uci] = card
            self.timings["card_deep"] += time.perf_counter() - t2
            self.counts["cards_deep"] += len(deep_queue)

        return cards

    def _derive_blueprints(self, nodes: Dict[str, Any], user_color: str) -> List[Dict[str, Any]]:
        """Derives data-driven piece homes & top traps grouped by pawn structure."""
        groups: Dict[str, Dict[str, Any]] = {}
        target_is_white = user_color == "w"

        for node in nodes.values():
            if node.get("kind") != "player" or node.get("ply", 0) < 8:
                continue
            board = chess.Board(node["fen"])
            sk = _pawn_structure_key(board)
            grp = groups.setdefault(sk, {"count": 0, "piece_homes": {}, "sample_fen": node["fen"]})
            grp["count"] += 1
            for sq in chess.SQUARES:
                p = board.piece_at(sq)
                if p and p.color == target_is_white and p.piece_type in (chess.KNIGHT, chess.BISHOP, chess.QUEEN, chess.ROOK):
                    label = f"{p.symbol().upper()}@{chess.square_name(sq)}"
                    grp["piece_homes"][label] = grp["piece_homes"].get(label, 0) + 1

        ranked = sorted(groups.items(), key=lambda kv: kv[1]["count"], reverse=True)[:5]
        out: List[Dict[str, Any]] = []
        for sk, g in ranked:
            top_homes = sorted(g["piece_homes"].items(), key=lambda kv: kv[1], reverse=True)[:8]
            out.append({
                "structureKey": sk,
                "nodes": g["count"],
                "sampleFen": g["sample_fen"],
                "pieceHomes": [h for h, _ in top_homes],
            })
        return out

    def compile(self, spec: RepertoireSpec, max_player_nodes: Optional[int] = None) -> Dict[str, Any]:
        budget = max_player_nodes if max_player_nodes is not None else spec.budget
        locked_map = _build_locked_move_map(spec)
        root_board = chess.Board()
        root_key = normalize_fen(root_board.fen())
        user_is_white = spec.color == "w"

        nodes: Dict[str, Any] = {}
        seen_structures: Set[str] = set()
        warnings: List[str] = []

        # Priority queue: (-reach_b4, ply, fen)
        pq: List[Tuple[float, int, str]] = [(-1.0, 0, root_board.fen())]
        enqueued: Set[str] = {root_key}
        reach_b4: Dict[str, float] = {root_key: 1.0}
        player_count = 0

        # Background Stockfish MultiPV prefetch keeps all workers saturated without changing DAG order.
        sf_workers = max(1, int(getattr(self.sf, "num_workers", 1)))
        prefetch_pool: Optional[ThreadPoolExecutor] = (
            ThreadPoolExecutor(max_workers=sf_workers) if sf_workers > 1 else None
        )
        in_flight_sf: Dict[str, Any] = {}
        user_turn_color = chess.WHITE if user_is_white else chess.BLACK

        def _schedule_prefetch() -> None:
            if prefetch_pool is None:
                return
            if len(in_flight_sf) >= sf_workers:
                return
            # Peek the top few heap entries without mutating pq ordering.
            for _, p_ply, p_fen in sorted(pq[:16]):
                if len(in_flight_sf) >= sf_workers:
                    break
                if p_ply >= spec.max_plies:
                    continue
                p_key = normalize_fen(p_fen)
                if p_key in nodes or p_key in in_flight_sf:
                    continue
                pb = chess.Board(p_fen)
                if pb.is_game_over() or pb.turn != user_turn_color:
                    continue
                in_flight_sf[p_key] = prefetch_pool.submit(
                    self.sf.analyze_multipv,
                    p_fen,
                    self.profile.sf_depth,
                    self.profile.sf_multipv,
                )

        try:
          while pq and player_count < budget:
            neg_r, ply, fen = heapq.heappop(pq)
            key = normalize_fen(fen)
            if key in nodes or ply >= spec.max_plies:
                continue
            board = chess.Board(fen)
            if board.is_game_over():
                continue

            is_player_turn = board.turn == user_turn_color
            if is_player_turn:
                # Drain prefetched SF future for this position first so _merge_oracle_candidates hits cache.
                fut = in_flight_sf.pop(key, None)
                if fut is not None:
                    fut.result()
                _schedule_prefetch()
                locked_uci = locked_map.get(key)
                candidates, sf_lines = self._merge_oracle_candidates(fen, locked_uci=locked_uci)
                # Compute transposition & structure fit bonuses
                transposes: Dict[str, bool] = {}
                struct_fit: Dict[str, float] = {}
                for c in candidates:
                    b2 = board.copy()
                    b2.push_uci(c["uci"])
                    nk = normalize_fen(b2.fen())
                    transposes[c["uci"]] = nk in nodes or nk in enqueued
                    struct_fit[c["uci"]] = 1.0 if _pawn_structure_key(b2) in seen_structures else 0.0

                # Two-ply practical EV + only-move pressure over opponent reply probs
                reply_stats: Dict[str, Dict[str, Any]] = {}
                for c in candidates[: self.profile.sf_multipv]:
                    b2 = board.copy()
                    b2.push_uci(c["uci"])
                    if b2.is_game_over():
                        continue
                    probs_b = self._band_probs(b2, self.profile.id, sf_lines=None)
                    t_s = time.perf_counter()
                    opp_scr = self.lc0.screen_1node(b2.fen())
                    self.timings["lc0_screen_1node"] += time.perf_counter() - t_s
                    top_opp = opp_scr.get("top_moves") or []
                    cliff = 0.0
                    if len(top_opp) >= 2:
                        cliff = max(0.0, float(top_opp[0]["win_stm"]) - float(top_opp[1]["win_stm"]))
                    reply_stats[c["uci"]] = {
                        "practical_ev": c["win_stm"],
                        "only_move_cliff": cliff,
                        "probs": probs_b,
                    }

                chosen, alts, w_list = select_best_player_move(
                    candidates,
                    self.profile,
                    reply_stats_by_move=reply_stats,
                    transposes_by_move=transposes,
                    struct_fit_by_move=struct_fit,
                    locked_uci=locked_uci,
                )
                warnings.extend(w_list)

                t_tp = time.perf_counter()
                threat_info = self.sf.threat_probe(fen, depth=14)
                self.timings["threat_probe"] += time.perf_counter() - t_tp

                explanation = _build_explanation(board, chosen["uci"], chosen.get("pv", []), threat_info)
                b_next = board.copy()
                b_next.push_uci(chosen["uci"])
                next_key = normalize_fen(b_next.fen())
                seen_structures.add(_pawn_structure_key(b_next))

                nodes[key] = {
                    "kind": "player",
                    "fen": fen,
                    "ply": ply,
                    "reach": {"b4": round(-neg_r, 5)},
                    "best": {
                        "uci": chosen["uci"],
                        "cp": chosen.get("cp", 0),
                        "winStm": chosen["win_stm"],
                        "deltaWin": chosen["deltaWin"],
                        "sfDeltaWin": chosen.get("sfDeltaWin", 0.0),
                        "pv": chosen.get("pv", [])[:6],
                    },
                    "alts": alts,
                    "explanation": explanation,
                    "next": next_key if ply + 1 < spec.max_plies and not b_next.is_game_over() else None,
                }
                player_count += 1
                self.counts["player_nodes"] += 1

                if ply + 1 < spec.max_plies and not b_next.is_game_over() and next_key not in nodes:
                    reach_b4[next_key] = max(reach_b4.get(next_key, 0.0), -neg_r)
                    enqueued.add(next_key)
                    heapq.heappush(pq, (-reach_b4[next_key], ply + 1, b_next.fen()))
            else:
                # Opponent node: compute frequencies for all 4 bands
                probs_by_band: Dict[BandId, Dict[str, float]] = {
                    bid: self._band_probs(board, bid) for bid in BAND_IDS
                }
                primary_probs = probs_by_band[self.profile.id]
                legal_moves = [m.uci() for m in board.legal_moves]

                # At root for Black repertoires, restrict to spec.root_moves if provided
                if ply == 0 and spec.root_moves:
                    root_ucis = [board.parse_san(s).uci() for s in spec.root_moves]
                    main_ucis = [u for u in root_ucis if u in legal_moves]
                else:
                    sorted_moves = sorted(legal_moves, key=lambda u: primary_probs.get(u, 0.0), reverse=True)
                    main_ucis = []
                    cum = 0.0
                    for u in sorted_moves:
                        p = primary_probs.get(u, 0.0)
                        if not main_ucis or p >= self.profile.main_branch_min_prob or cum < self.profile.main_branch_mass:
                            main_ucis.append(u)
                            cum += p
                        if cum >= self.profile.main_branch_mass and p < self.profile.main_branch_min_prob:
                            break
                        if len(main_ucis) >= 6:
                            break

                children: Dict[str, str] = {}
                for u in main_ucis:
                    b2 = board.copy()
                    b2.push_uci(u)
                    ck = normalize_fen(b2.fen())
                    children[u] = ck
                    if ck not in nodes and ply + 1 < spec.max_plies and not b2.is_game_over():
                        child_reach = (-neg_r) * max(0.01, primary_probs.get(u, 0.0))
                        if child_reach > reach_b4.get(ck, -1.0):
                            reach_b4[ck] = child_reach
                        enqueued.add(ck)
                        heapq.heappush(pq, (-reach_b4[ck], ply + 1, b2.fen()))

                _schedule_prefetch()
                skipped = [u for u in legal_moves if u not in children]
                cards = self._build_response_cards(board, skipped, probs_by_band)

                nodes[key] = {
                    "kind": "opponent",
                    "fen": fen,
                    "ply": ply,
                    "reach": {"b4": round(-neg_r, 5)},
                    "probs": probs_by_band,
                    "children": children,
                    "cards": cards,
                }
                self.counts["opponent_nodes"] += 1
        finally:
            if prefetch_pool is not None:
                prefetch_pool.shutdown(wait=True)

        # Clean dangling next/children pointing to unexpanded frontier nodes at budget cutoff
        # and enforce strict ply monotonicity (ply(child) > ply(parent)) so back-transpositions
        # (e.g. bishop/knight retreats) can never form a cycle in the DAG.
        for node in nodes.values():
            src_ply = int(node.get("ply", 0))
            if node.get("kind") == "player":
                nxt = node.get("next")
                if nxt not in nodes or int(nodes[nxt].get("ply", 0)) <= src_ply:
                    node["next"] = None
            else:
                kept_children: Dict[str, str] = {}
                moved_to_cards: List[str] = []
                for u, ck in list((node.get("children") or {}).items()):
                    if ck in nodes and int(nodes[ck].get("ply", 0)) > src_ply:
                        kept_children[u] = ck
                    else:
                        moved_to_cards.append(u)
                node["children"] = kept_children
                if moved_to_cards:
                    extra_cards = self._build_response_cards(
                        chess.Board(node["fen"]),
                        moved_to_cards,
                        node.get("probs", {}),
                    )
                    node.setdefault("cards", {}).update(extra_cards)

        bands_stats = {
            bid: compute_efd_and_curve(root_key, nodes, bid, max_full_moves=spec.max_plies // 2)
            for bid in BAND_IDS
        }
        blueprints = self._derive_blueprints(nodes, spec.color)

        return {
            "schemaVersion": OPENING_SCHEMA_VERSION,
            "id": spec.id,
            "name": spec.name,
            "color": spec.color,
            "description": spec.description,
            "primaryBand": self.profile.id,
            "deltaMaxWinPct": self.profile.delta_max_win_pct,
            "budget": budget,
            "root": root_key,
            "playerNodes": self.counts["player_nodes"],
            "opponentNodes": self.counts["opponent_nodes"],
            "bands": bands_stats,
            "blueprints": blueprints,
            "warnings": warnings[:25],
            "nodes": nodes,
        }

    def run_benchmark(self, spec: RepertoireSpec, sample_nodes: int = 20) -> Dict[str, Any]:
        """Runs a small benchmark compile to print exact timing & ETA for 500/800/1200 nodes."""
        t_start = time.perf_counter()
        self.compile(spec, max_player_nodes=sample_nodes)
        elapsed = max(0.001, time.perf_counter() - t_start)
        per_node = elapsed / max(1, self.counts["player_nodes"])

        projections = {
            "500": round((per_node * 500) / 60.0, 1),
            "800": round((per_node * 800) / 60.0, 1),
            "1200": round((per_node * 1200) / 60.0, 1),
        }
        report = {
            "sampleNodes": self.counts["player_nodes"],
            "elapsedSec": round(elapsed, 2),
            "secPerPlayerNode": round(per_node, 2),
            "etaMinutes": projections,
            "timingsSec": {k: round(v, 2) for k, v in self.timings.items()},
            "counts": dict(self.counts),
        }
        print("=== 20-Node Opening Compiler Benchmark ===")
        print(f"Elapsed: {report['elapsedSec']}s ({report['secPerPlayerNode']}s / player node)")
        print(
            f"Projected ETA: 500 nodes={projections['500']} min | "
            f"800 nodes={projections['800']} min | 1200 nodes={projections['1200']} min"
        )
        print(f"Breakdown (sec): {report['timingsSec']}")
        print(f"Counts: {report['counts']}")
        return report
