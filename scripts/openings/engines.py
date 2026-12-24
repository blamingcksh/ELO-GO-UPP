"""Resumable engine oracles (Stockfish MultiPV, Lc0 BT4 CUDA, optional Maia-2 for Bands 1-3)."""

from __future__ import annotations

import json
import logging
import math
import queue
import re
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    import chess  # type: ignore
    import chess.engine  # type: ignore
except ImportError:  # pragma: no cover - optional on lightweight local runs
    chess = None  # type: ignore


def cp_to_win_pct(cp: float) -> float:
    """Lichess win% formula from centipawns. Mirrors `src/engine/openingAccuracy.ts`."""
    clamped = max(-4000.0, min(4000.0, float(cp)))
    return 50.0 + 50.0 * (2.0 / (1.0 + math.exp(-0.00368208 * clamped)) - 1.0)


def move_accuracy(win_drop: float) -> float:
    """Lichess move accuracy formula from win% lost. Mirrors `src/engine/openingAccuracy.ts`."""
    if not math.isfinite(win_drop) or win_drop <= 0.0:
        return 100.0
    raw = 103.1668 * math.exp(-0.04354 * win_drop) - 3.1669
    return max(0.0, min(100.0, raw))


def mate_to_win_pct(mate: int) -> float:
    if mate > 0:
        return 99.9
    if mate < 0:
        return 0.1
    return 50.0


def normalize_fen(fen: str) -> str:
    """Strips halfmove/fullmove/ep counters so transpositions merge identically."""
    parts = fen.strip().split()
    if len(parts) < 3:
        return fen.strip()
    return f"{parts[0]} {parts[1]} {parts[2]}"


_CASTLING_UCI_MAP: Dict[str, str] = {
    "e1h1": "e1g1",
    "e1a1": "e1c1",
    "e8h8": "e8g8",
    "e8a8": "e8c8",
}


def normalize_castling_uci(fen_or_board: Any, uci: str) -> str:
    """Converts Lc0's king-captures-rook castling UCI (e1h1/e1a1/e8h8/e8a8) to standard UCI."""
    mapped = _CASTLING_UCI_MAP.get(uci)
    if mapped is None or chess is None:
        return uci
    board = chess.Board(fen_or_board) if isinstance(fen_or_board, str) else fen_or_board
    from_sq = chess.parse_square(uci[:2])
    piece = board.piece_at(from_sq)
    if piece is not None and piece.piece_type == chess.KING:
        return mapped
    return uci


def _normalize_lc0_result(fen: str, res: Dict[str, Any]) -> Dict[str, Any]:
    """Ensures cached or fresh Lc0 outputs use standard castling UCI (e1g1/e1c1/e8g8/e8c8)."""
    if chess is None or not res:
        return res
    # Fast path: only instantiate Board when a castling-style token is actually present.
    has_raw = (
        res.get("bestmove") in _CASTLING_UCI_MAP
        or any(u in _CASTLING_UCI_MAP for u in (res.get("policy") or {}))
        or any(m.get("uci") in _CASTLING_UCI_MAP for m in (res.get("top_moves") or []))
        or any(u in _CASTLING_UCI_MAP for u in (res.get("pv") or []))
    )
    if not has_raw:
        return res
    board = chess.Board(fen)
    bestmove = normalize_castling_uci(board, str(res.get("bestmove", "")))
    pv_out: List[str] = []
    b_pv = board.copy()
    for mv_u in res.get("pv") or []:
        norm_u = normalize_castling_uci(b_pv, str(mv_u))
        pv_out.append(norm_u)
        try:
            mv = chess.Move.from_uci(norm_u)
            if mv in b_pv.legal_moves:
                b_pv.push(mv)
            else:
                break
        except Exception:
            break
    policy_out: Dict[str, float] = {}
    for u, p in (res.get("policy") or {}).items():
        nu = normalize_castling_uci(board, str(u))
        policy_out[nu] = max(policy_out.get(nu, 0.0), float(p))
    top_out: List[Dict[str, Any]] = []
    seen_top = set()
    for m in res.get("top_moves") or []:
        nu = normalize_castling_uci(board, str(m.get("uci", "")))
        if nu in seen_top:
            continue
        seen_top.add(nu)
        top_out.append({**m, "uci": nu})
    return {
        **res,
        "bestmove": bestmove,
        "pv": pv_out,
        "policy": policy_out,
        "top_moves": top_out,
    }


class EvalCache:
    """Append-only resumable JSONL cache for Drive checkpointing across Colab sessions."""

    def __init__(self, path: Optional[Path] = None, flush_every: int = 25) -> None:
        self.path = Path(path) if path is not None else None
        self.flush_every = max(1, flush_every)
        self._data: Dict[str, Any] = {}
        self._lock = threading.Lock()
        self._pending_writes = 0
        self._fh = None
        if self.path is not None:
            self._load()

    def _load(self) -> None:
        assert self.path is not None
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.exists():
            with self.path.open("r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                        if isinstance(rec, dict) and "k" in rec and "v" in rec:
                            self._data[str(rec["k"])] = rec["v"]
                    except json.JSONDecodeError:
                        # Tolerate a partial trailing line after an abrupt Colab disconnect.
                        continue
        self._fh = self.path.open("a", encoding="utf-8")

    def get(self, key: str) -> Any:
        with self._lock:
            return self._data.get(key)

    def put(self, key: str, value: Any) -> None:
        with self._lock:
            self._data[key] = value
            if self._fh is not None:
                self._fh.write(json.dumps({"k": key, "v": value}, separators=(",", ":")) + "\n")
                self._pending_writes += 1
                if self._pending_writes >= self.flush_every:
                    self._fh.flush()
                    self._pending_writes = 0

    def flush(self) -> None:
        with self._lock:
            if self._fh is not None:
                self._fh.flush()
                self._pending_writes = 0

    def close(self) -> None:
        with self._lock:
            if self._fh is not None:
                self._fh.flush()
                self._fh.close()
                self._fh = None

    def __len__(self) -> int:
        with self._lock:
            return len(self._data)


def _score_to_cp_mate_win(score: Any, turn: bool) -> Tuple[int, Optional[int], float]:
    pov = score.pov(turn)
    if pov.is_mate():
        mate = int(pov.mate() or 0)
        cp = 10000 - abs(mate) * 10 if mate > 0 else -10000 + abs(mate) * 10
        return cp, mate, mate_to_win_pct(mate)
    cp = int(pov.score() or 0)
    win = cp_to_win_pct(cp)
    try:
        wdl = pov.wdl()
        if wdl is not None:
            total = wdl.wins + wdl.draws + wdl.losses
            if total > 0:
                win = ((wdl.wins + 0.5 * wdl.draws) / total) * 100.0
    except Exception:
        pass
    return cp, None, round(win, 3)


class StockfishOracle:
    """Thread-safe pool of native Stockfish UCI processes with EvalCache backing."""

    def __init__(
        self,
        binary_path: str,
        cache: EvalCache,
        num_workers: int = 2,
        threads_per_worker: int = 4,
        hash_mb: int = 512,
    ) -> None:
        if chess is None:
            raise RuntimeError("python-chess is required for StockfishOracle")
        self.binary_path = binary_path
        self.cache = cache
        self.num_workers = max(1, num_workers)
        self.threads_per_worker = max(1, threads_per_worker)
        self.hash_mb = max(32, hash_mb)
        self._pool: "queue.Queue[chess.engine.SimpleEngine]" = queue.Queue()
        self._all: List[Any] = []
        self._start_lock = threading.Lock()
        self._started = False

    def start(self) -> None:
        if self._started:
            return
        with self._start_lock:
            if self._started:
                return
            for _ in range(self.num_workers):
                eng = chess.engine.SimpleEngine.popen_uci(self.binary_path)
                eng.configure({
                    "Threads": self.threads_per_worker,
                    "Hash": self.hash_mb,
                    "UCI_ShowWDL": True,
                })
                self._all.append(eng)
                self._pool.put(eng)
            self._started = True

    def close(self) -> None:
        for eng in self._all:
            try:
                eng.quit()
            except Exception:
                pass
        self._all.clear()
        self._started = False

    def analyze_multipv(self, fen: str, depth: int = 25, multipv: int = 5) -> List[Dict[str, Any]]:
        key = f"{normalize_fen(fen)}|sf|d={depth}|pv={multipv}"
        cached = self.cache.get(key)
        if cached is not None:
            return cached

        self.start()
        board = chess.Board(fen)
        eng = self._pool.get()
        try:
            raw = eng.analyse(board, chess.engine.Limit(depth=depth), multipv=multipv)
            rows = raw if isinstance(raw, list) else [raw]
            lines: List[Dict[str, Any]] = []
            for info in rows:
                pv = [m.uci() for m in info.get("pv", [])]
                if not pv:
                    continue
                cp, mate, win_stm = _score_to_cp_mate_win(info["score"], board.turn)
                lines.append({
                    "uci": pv[0],
                    "pv": pv[:8],
                    "cp": cp,
                    "mate": mate,
                    "win_stm": round(win_stm, 3),
                    "depth": int(info.get("depth", depth)),
                })
            lines.sort(key=lambda r: r["win_stm"], reverse=True)
            self.cache.put(key, lines)
            return lines
        finally:
            self._pool.put(eng)

    def verify_move(self, fen: str, depth: int = 16) -> Dict[str, Any]:
        lines = self.analyze_multipv(fen, depth=depth, multipv=1)
        if not lines:
            return {"uci": "", "pv": [], "cp": 0, "mate": None, "win_stm": 50.0, "depth": depth}
        return lines[0]

    def threat_probe(self, fen: str, depth: int = 14) -> Dict[str, Any]:
        """Flips side-to-move (null move) to detect what the opponent is threatening right now."""
        key = f"{normalize_fen(fen)}|sf_threat|d={depth}"
        cached = self.cache.get(key)
        if cached is not None:
            return cached

        board = chess.Board(fen)
        if board.is_check() or board.is_game_over():
            out = {"threat_uci": "", "threat_cp": 0, "threat_win_opp": 50.0}
            self.cache.put(key, out)
            return out

        null_board = board.copy()
        null_board.push(chess.Move.null())
        if null_board.is_game_over():
            out = {"threat_uci": "", "threat_cp": 0, "threat_win_opp": 50.0}
            self.cache.put(key, out)
            return out

        self.start()
        eng = self._pool.get()
        try:
            # Suppress harmless python-chess warning about null move history.
            ce_logger = logging.getLogger("chess.engine")
            prev_lvl = ce_logger.level
            ce_logger.setLevel(logging.ERROR)
            try:
                info = eng.analyse(null_board, chess.engine.Limit(depth=depth))
            finally:
                ce_logger.setLevel(prev_lvl)
            pv = [m.uci() for m in info.get("pv", [])]
            cp, _, win_opp = _score_to_cp_mate_win(info["score"], null_board.turn)
            out = {
                "threat_uci": pv[0] if pv else "",
                "threat_cp": cp,
                "threat_win_opp": round(win_opp, 3),
            }
            self.cache.put(key, out)
            return out
        finally:
            self._pool.put(eng)


_INFO_WDL_RE = re.compile(r"wdl\s+(\d+)\s+(\d+)\s+(\d+)")
_INFO_PV_RE = re.compile(r"\bpv\s+(.+)$")
_VERB_MOVE_RE = re.compile(
    r"info string\s+([a-h][1-8][a-h][1-8][qrbn]?)\s+.*?N:\s*(\d+).*?P:\s*([\d.]+)%.*?(?:Q:\s*([-\d.]+))?"
)


class Lc0Oracle:
    """Native CUDA Lc0 BT4 wrapper supporting 1-node batched policy screening & tie-break search."""

    def __init__(
        self,
        binary_path: str,
        weights_path: str,
        cache: EvalCache,
        backend: str = "cuda-fp16",
    ) -> None:
        if chess is None:
            raise RuntimeError("python-chess is required for Lc0Oracle")
        self.binary_path = binary_path
        self.weights_path = weights_path
        self.cache = cache
        self.backend = backend
        self._proc = None
        self._stderr_path = Path("/tmp/lc0_oracle_stderr.log")
        self._stderr_fh = None
        self._lock = threading.Lock()

    def _tail_stderr(self, max_chars: int = 1200) -> str:
        try:
            if self._stderr_path.exists():
                return self._stderr_path.read_text(encoding="utf-8", errors="ignore")[-max_chars:].strip()
        except Exception:
            pass
        return ""

    def _ensure_proc(self):
        import subprocess

        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        if self._stderr_fh is not None:
            try:
                self._stderr_fh.close()
            except Exception:
                pass
        self._stderr_fh = self._stderr_path.open("w", encoding="utf-8")
        args = [
            self.binary_path,
            f"--weights={self.weights_path}",
            f"--backend={self.backend}",
            "--show-wdl",
            "--verbose-move-stats",
            "--minibatch-size=64",
            "--threads=2",
        ]
        self._proc = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self._stderr_fh,
            text=True,
            bufsize=1,
        )
        assert self._proc.stdin and self._proc.stdout
        self._proc.stdin.write("uci\n")
        self._proc.stdin.flush()
        while True:
            line = self._proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Lc0 exited during uci init. stderr={self._tail_stderr()}")
            if line.strip() == "uciok":
                break
        self._proc.stdin.write("isready\n")
        self._proc.stdin.flush()
        while True:
            line = self._proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Lc0 exited during isready. stderr={self._tail_stderr()}")
            if line.strip() == "readyok":
                break
        return self._proc

    def close(self) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.write("quit\n")
                    self._proc.stdin.flush()
                self._proc.wait(timeout=3)
            except Exception:
                self._proc.kill()
            self._proc = None
        if self._stderr_fh is not None:
            try:
                self._stderr_fh.close()
            except Exception:
                pass
            self._stderr_fh = None

    def analyze(self, fen: str, nodes: int = 8000) -> Dict[str, Any]:
        """Runs Lc0 BT4 search returning WDL win%, policy priors, and top moves."""
        key = f"{normalize_fen(fen)}|lc0|n={nodes}"
        cached = self.cache.get(key)
        if cached is not None:
            return _normalize_lc0_result(fen, cached)

        with self._lock:
            proc = self._ensure_proc()
            assert proc.stdin and proc.stdout
            proc.stdin.write(f"position fen {fen}\n")
            proc.stdin.write(f"go nodes {max(1, int(nodes))}\n")
            proc.stdin.flush()

            bestmove = ""
            pv: List[str] = []
            win_stm = 50.0
            policy: Dict[str, float] = {}
            q_by_move: Dict[str, float] = {}
            visits_by_move: Dict[str, int] = {}

            while True:
                line = proc.stdout.readline()
                if not line:
                    break
                s = line.strip()
                if s.startswith("info string"):
                    m = _VERB_MOVE_RE.match(s)
                    if m:
                        uci = m.group(1)
                        visits_by_move[uci] = int(m.group(2))
                        policy[uci] = round(float(m.group(3)) / 100.0, 5)
                        if m.group(4) is not None:
                            q_by_move[uci] = float(m.group(4))
                elif s.startswith("info "):
                    wm = _INFO_WDL_RE.search(s)
                    if wm:
                        w, d, l = int(wm.group(1)), int(wm.group(2)), int(wm.group(3))
                        total = w + d + l
                        if total > 0:
                            win_stm = ((w + 0.5 * d) / total) * 100.0
                    pm = _INFO_PV_RE.search(s)
                    if pm:
                        pv = pm.group(1).split()[:8]
                elif s.startswith("bestmove"):
                    parts = s.split()
                    if len(parts) >= 2 and parts[1] != "(none)":
                        bestmove = parts[1]
                    break

        # Sort candidate moves by Q when visited, else policy prior.
        moves = sorted(
            policy.keys() | visits_by_move.keys(),
            key=lambda u: (visits_by_move.get(u, 0), q_by_move.get(u, -2.0), policy.get(u, 0.0)),
            reverse=True,
        )
        top_moves = [
            {
                "uci": u,
                "visits": visits_by_move.get(u, 0),
                "policy": policy.get(u, 0.0),
                "win_stm": round(
                    max(0.0, min(100.0, (q_by_move[u] * 0.5 + 0.5) * 100.0))
                    if u in q_by_move
                    else win_stm,
                    3,
                ),
            }
            for u in moves[:8]
        ]

        out = _normalize_lc0_result(
            fen,
            {
                "bestmove": bestmove,
                "pv": pv,
                "win_stm": round(win_stm, 3),
                "policy": policy,
                "top_moves": top_moves,
            },
        )
        self.cache.put(key, out)
        return out

    def screen_1node(self, fen: str) -> Dict[str, Any]:
        """Ultra-fast 1-node BT4 policy+value head screening (~1-2 ms on A100)."""
        return self.analyze(fen, nodes=1)

    def predict_2500_moves(
        self,
        fen: str,
        sf_lines: Optional[List[Dict[str, Any]]] = None,
        policy_weight: float = 0.70,
        sf_temperature_win: float = 1.6,
    ) -> Dict[str, float]:
        """Predicts 2500+ reply distribution using Lc0 BT4 policy + optional Stockfish softmax.

        Replaces Maia-2 on Band 4 sparse nodes (Maia-2 caps out at 1900-2000).
        """
        screen = self.screen_1node(fen)
        policy = screen.get("policy", {}) or {}
        if not policy and not sf_lines:
            return {}

        p_sum = sum(max(0.0, v) for v in policy.values())
        norm_policy = {u: v / p_sum for u, v in policy.items() if v > 0} if p_sum > 0 else {}

        norm_sf: Dict[str, float] = {}
        if sf_lines:
            best_w = max(float(l.get("win_stm", 50.0)) for l in sf_lines)
            exps = {
                str(l["uci"]): math.exp((float(l.get("win_stm", 50.0)) - best_w) / max(0.2, sf_temperature_win))
                for l in sf_lines
                if l.get("uci")
            }
            s_sum = sum(exps.values())
            if s_sum > 0:
                norm_sf = {u: v / s_sum for u, v in exps.items()}

        if not norm_sf:
            return norm_policy
        if not norm_policy:
            return norm_sf

        sw = 1.0 - policy_weight
        merged: Dict[str, float] = {}
        for u in norm_policy.keys() | norm_sf.keys():
            merged[u] = policy_weight * norm_policy.get(u, 0.0) + sw * norm_sf.get(u, 0.0)
        total = sum(merged.values())
        if total <= 0:
            return {}
        return {u: round(v / total, 5) for u, v in sorted(merged.items(), key=lambda kv: kv[1], reverse=True)}


class Maia2Oracle:
    """Optional Maia-2 CUDA fallback STRICTLY for Bands 1-3 sparse nodes at ply >= 10."""

    def __init__(self, enabled: bool = False) -> None:
        self.enabled = enabled
        self._model = None
        self._prepared = None

    def load(self) -> None:
        if not self.enabled:
            return
        try:
            from maia2 import inference, model  # type: ignore
            self._model = model.from_pretrained(type="rapid", device="gpu")
            self._prepared = inference.prepare()
        except Exception as exc:
            raise RuntimeError(f"Failed to load Maia-2 CUDA oracle: {exc}") from exc

    def predict(self, fen: str, elo: int, ply: int) -> Dict[str, float]:
        if not self.enabled or ply < 10 or elo >= 2200:
            return {}
        if self._model is None:
            self.load()
        from maia2 import inference  # type: ignore

        move_probs, _ = inference.inference_each(self._model, self._prepared, fen, elo, elo)
        total = sum(move_probs.values())
        if total <= 0:
            return {}
        return {u: round(float(p) / total, 5) for u, p in sorted(move_probs.items(), key=lambda kv: kv[1], reverse=True)}
