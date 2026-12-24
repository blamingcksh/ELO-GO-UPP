"""Frequency table builder for Bands 1-4 (Colab Pro CPU High-RAM — zero GPU burned).

Sources:
- Band 4 (2500+ Master/GM): LumbrasGigaBase `.7z` / `.pgn` in Google Drive (primary 2400+ OTB)
  + TWIC weekly zips (fetched with browser User-Agent header to avoid HTTP 403)
  + Lichess 2500+ Blitz stream (Lichess Rapid is NEVER used for Band 4).
- Bands 1-3 (1000-1400, 1400-1800, 1800-2200): single-pass Lichess Rapid stream
  + optional ELO GO UPP backup JSON blend for the user's real Chess.com/Lichess opponents.
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import os
import re
import struct
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Dict, Iterator, List, Optional, TextIO, Tuple

try:
    import chess  # type: ignore
    import chess.pgn  # type: ignore
except ImportError:  # pragma: no cover
    chess = None  # type: ignore

try:
    import requests  # type: ignore
except ImportError:  # pragma: no cover
    requests = None  # type: ignore

try:
    import zstandard  # type: ignore
except ImportError:  # pragma: no cover
    zstandard = None  # type: ignore

from .config import TWIC_HEADERS
from .engines import normalize_fen


def fnv1a_64(text: str) -> int:
    """Deterministic 64-bit FNV-1a hash used for compact `human-b<1-4>.bin` browser lookup."""
    h = 0xCBF29CE484222325
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return h


class PositionFreqTable:
    """Stores per-position move frequencies: norm_fen -> uci -> [games, white_score_x2]."""

    def __init__(self, band_id: str) -> None:
        self.band_id = band_id
        self.positions: Dict[str, Dict[str, List[int]]] = {}
        self.games_ingested = 0

    def add_move(self, norm_fen: str, uci: str, white_score_x2: int, weight: int = 1) -> None:
        moves = self.positions.get(norm_fen)
        if moves is None:
            moves = {}
            self.positions[norm_fen] = moves
        stat = moves.get(uci)
        if stat is None:
            moves[uci] = [weight, white_score_x2 * weight]
        else:
            stat[0] += weight
            stat[1] += white_score_x2 * weight

    def total_games(self, fen_or_norm: str) -> int:
        key = normalize_fen(fen_or_norm)
        moves = self.positions.get(key)
        if not moves:
            return 0
        return sum(s[0] for s in moves.values())

    def get_probs(self, fen_or_norm: str, min_games: int = 1) -> Dict[str, float]:
        key = normalize_fen(fen_or_norm)
        moves = self.positions.get(key)
        if not moves:
            return {}
        total = sum(s[0] for s in moves.values())
        if total < min_games or total <= 0:
            return {}
        return {
            uci: round(stat[0] / total, 5)
            for uci, stat in sorted(moves.items(), key=lambda kv: kv[1][0], reverse=True)
        }

    def prune(self, min_games: int = 10) -> int:
        drop = [k for k, mv in self.positions.items() if sum(s[0] for s in mv.values()) < min_games]
        for k in drop:
            del self.positions[k]
        return len(drop)

    def merge_from(self, other: "PositionFreqTable", weight: int = 1) -> None:
        for norm_fen, mv_map in other.positions.items():
            for uci, (games, w_x2) in mv_map.items():
                dst = self.positions.setdefault(norm_fen, {})
                stat = dst.get(uci)
                if stat is None:
                    dst[uci] = [games * weight, w_x2 * weight]
                else:
                    stat[0] += games * weight
                    stat[1] += w_x2 * weight
        self.games_ingested += other.games_ingested

    def save_json_gz(self, path: Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "band": self.band_id,
            "gamesIngested": self.games_ingested,
            "positions": self.positions,
        }
        with gzip.open(path, "wt", encoding="utf-8") as fh:
            json.dump(payload, fh, separators=(",", ":"))

    @classmethod
    def load_json_gz(cls, path: Path) -> "PositionFreqTable":
        with gzip.open(path, "rt", encoding="utf-8") as fh:
            payload = json.load(fh)
        tbl = cls(str(payload.get("band", "unknown")))
        tbl.games_ingested = int(payload.get("gamesIngested", 0))
        tbl.positions = payload.get("positions", {})
        return tbl

    def save_binary(self, path: Path, max_moves_per_pos: int = 6, min_games: int = 20) -> int:
        """Writes compact sorted binary lookup table `human-b<1-4>.bin` for lazy browser patches.

        Layout:
          header: b'EGUF' + uint16(version=1) + uint32(num_positions)
          records sorted by uint64 fnv1a_64(norm_fen):
            uint64(hash), uint32(total_games), uint8(num_moves),
            num_moves * (uint16(prob_bp), uint8(uci_len), ascii(uci))
        """
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        records: List[Tuple[int, int, List[Tuple[int, bytes]]]] = []
        for norm_fen, mv_map in self.positions.items():
            total = sum(s[0] for s in mv_map.values())
            if total < min_games:
                continue
            top = sorted(mv_map.items(), key=lambda kv: kv[1][0], reverse=True)[:max_moves_per_pos]
            packed_moves = [
                (min(10000, max(0, round((s[0] / total) * 10000))), uci.encode("ascii"))
                for uci, s in top
                if len(uci) <= 5
            ]
            if packed_moves:
                records.append((fnv1a_64(norm_fen), min(0xFFFFFFFF, total), packed_moves))
        records.sort(key=lambda r: r[0])

        with path.open("wb") as fh:
            fh.write(b"EGUF")
            fh.write(struct.pack("<HI", 1, len(records)))
            for h, total, moves in records:
                fh.write(struct.pack("<QIB", h, total, len(moves)))
                for prob_bp, uci_b in moves:
                    fh.write(struct.pack("<HB", prob_bp, len(uci_b)))
                    fh.write(uci_b)
        return len(records)

    def summarize(self) -> Dict[str, int]:
        return {
            "gamesIngested": self.games_ingested,
            "uniquePositions": len(self.positions),
        }


def blend_tables(
    primary: PositionFreqTable,
    secondary: PositionFreqTable,
    primary_weight: float = 0.65,
    secondary_weight: float = 0.35,
    out_band_id: str = "b4",
    scale_games: int = 1000,
) -> PositionFreqTable:
    """Blends two frequency tables with normalized per-position probability weighting.

    Prevents a massive Lichess 2500+ Blitz sample from drowning out 2400+ OTB theory.
    """
    out = PositionFreqTable(out_band_id)
    out.games_ingested = primary.games_ingested + secondary.games_ingested
    all_keys = primary.positions.keys() | secondary.positions.keys()

    for key in all_keys:
        m1 = primary.positions.get(key)
        m2 = secondary.positions.get(key)
        if m1 and not m2:
            out.positions[key] = {u: list(s) for u, s in m1.items()}
            continue
        if m2 and not m1:
            out.positions[key] = {u: list(s) for u, s in m2.items()}
            continue
        assert m1 is not None and m2 is not None
        t1 = sum(s[0] for s in m1.values())
        t2 = sum(s[0] for s in m2.values())
        if t1 <= 0 or t2 <= 0:
            continue
        target_total = max(t1, min(t1 + t2, max(scale_games, t1)))
        dst: Dict[str, List[int]] = {}
        for u in m1.keys() | m2.keys():
            s1 = m1.get(u, [0, 0])
            s2 = m2.get(u, [0, 0])
            p = primary_weight * (s1[0] / t1) + secondary_weight * (s2[0] / t2)
            cnt = max(1, round(p * target_total)) if p > 0 else 0
            if cnt <= 0:
                continue
            w1 = (s1[1] / s1[0]) if s1[0] > 0 else 1.0
            w2 = (s2[1] / s2[0]) if s2[0] > 0 else 1.0
            w_avg = (
                primary_weight * (s1[0] / t1) * w1 + secondary_weight * (s2[0] / t2) * w2
            ) / max(1e-9, p)
            dst[u] = [cnt, round(cnt * w_avg)]
        if dst:
            out.positions[key] = dst
    return out


def _result_to_white_score_x2(result: str) -> Optional[int]:
    if result == "1-0":
        return 2
    if result == "0-1":
        return 0
    if result == "1/2-1/2":
        return 1
    return None


def _parse_elo(raw: str) -> Optional[int]:
    try:
        val = int(raw.strip())
        return val if val > 0 else None
    except Exception:
        return None


_TIME_CTRL_RE = re.compile(r"^(\d+)\+(\d+)$")


def _ingest_pgn_stream(
    fh: TextIO,
    target_fn,
    max_plies: int = 24,
    max_games: Optional[int] = None,
    progress_every: int = 25000,
) -> int:
    """Fast header-first PGN scanner invoking `target_fn(headers) -> list[(table, weight)]`."""
    if chess is None:
        raise RuntimeError("python-chess is required to ingest PGN files")
    processed = 0
    pending: Optional[str] = None
    while max_games is None or processed < max_games:
        # Read headers directly (no chess.pgn.read_game overhead).
        headers: Dict[str, str] = {}
        while True:
            if pending is not None:
                line = pending
                pending = None
            else:
                line = fh.readline()
            if not line:
                return processed
            s = line.strip()
            if not s:
                if headers:
                    break
                continue
            if s.startswith("[") and s.endswith('"]'):
                sp = s.find(" ")
                if sp > 1:
                    headers[s[1:sp]] = s[sp + 2 : -2]
            elif headers:
                pending = line
                break

        # Read body lines cheaply without parsing moves unless target matches.
        body_lines: List[str] = []
        while True:
            if pending is not None:
                line = pending
                pending = None
            else:
                line = fh.readline()
            if not line:
                break
            s = line.strip()
            if not s:
                if body_lines:
                    break
                continue
            if s.startswith("[") and body_lines:
                pending = line
                break
            body_lines.append(line)

        if not body_lines:
            continue
        targets: List[Tuple[PositionFreqTable, int]] = target_fn(headers)
        if not targets:
            continue
        if headers.get("SetUp") == "1":
            continue
        res = headers.get("Result", "")
        wx2 = _result_to_white_score_x2(res)
        if wx2 is None:
            continue

        body_text = " ".join(body_lines)
        pushed = 0
        if "(" not in body_text and "{" not in body_text:
            board = chess.Board()
            for norm, uci in _push_san_fast(board, body_text, max_plies):
                for tbl, wt in targets:
                    tbl.add_move(norm, uci, wx2, weight=wt)
                pushed += 1
        else:
            pgn_text = "".join(f'[{k} "{v}"]\n' for k, v in headers.items()) + "\n" + body_text
            game = chess.pgn.read_game(io.StringIO(pgn_text))
            if game is None:
                continue
            board = game.board()
            for ply, mv in enumerate(game.mainline_moves()):
                if ply >= max_plies:
                    break
                norm = normalize_fen(board.fen())
                uci = mv.uci()
                for tbl, wt in targets:
                    tbl.add_move(norm, uci, wx2, weight=wt)
                board.push(mv)
                pushed += 1

        if pushed > 0:
            for tbl, _ in targets:
                tbl.games_ingested += 1
            processed += 1
            if progress_every and processed % progress_every == 0:
                print(f"  ...ingested {processed:,} matching games")
    return processed


def ingest_pgn_file(
    pgn_path: Path,
    table: PositionFreqTable,
    min_elo: int = 2400,
    max_plies: int = 24,
    weight: int = 1,
) -> int:
    """Ingests a single PGN file into `table`, filtering both players >= `min_elo`."""
    def pick(headers) -> List[Tuple[PositionFreqTable, int]]:
        w_elo = _parse_elo(headers.get("WhiteElo", ""))
        b_elo = _parse_elo(headers.get("BlackElo", ""))
        if w_elo is None or b_elo is None:
            return []
        if w_elo < min_elo or b_elo < min_elo:
            return []
        return [(table, weight)]

    with pgn_path.open("r", encoding="utf-8", errors="ignore") as fh:
        return _ingest_pgn_stream(fh, pick, max_plies=max_plies)


def _extract_7z_pgns(archive_path: Path, out_dir: Path) -> List[Path]:
    """Extracts `.pgn` files from a `.7z` archive using `7z` CLI (preferred) or `py7zr`."""
    if subprocess.call(["which", "7z"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0:
        subprocess.check_call(
            ["7z", "x", "-y", f"-o{out_dir}", str(archive_path), "*.pgn"],
            stdout=subprocess.DEVNULL,
        )
    else:
        import py7zr  # type: ignore
        with py7zr.SevenZipFile(archive_path, mode="r") as zf:
            names = [n for n in zf.getnames() if n.lower().endswith(".pgn")]
            zf.extract(path=out_dir, targets=names)
    return sorted(out_dir.rglob("*.pgn"))


def ingest_lumbras_dir(
    dir_path: Path,
    min_elo: int = 2400,
    max_plies: int = 24,
) -> PositionFreqTable:
    """Primary Band 4 OTB 2400+ source: scans a Drive folder for LumbrasGigaBase `.7z` or `.pgn` files."""
    dir_path = Path(dir_path)
    table = PositionFreqTable("b4_otb_lumbras")
    if not dir_path.exists():
        print(f"[Lumbras] Directory not found: {dir_path} (skipping)")
        return table

    pgn_files = sorted(dir_path.glob("*.pgn"))
    archives = sorted(dir_path.glob("*.7z"))
    print(f"[Lumbras] Found {len(archives)} .7z archive(s) and {len(pgn_files)} .pgn file(s)")

    for pgn in pgn_files:
        n = ingest_pgn_file(pgn, table, min_elo=min_elo, max_plies=max_plies)
        print(f"[Lumbras] {pgn.name}: +{n:,} games (>= {min_elo})")

    for arc in archives:
        with tempfile.TemporaryDirectory() as tmp:
            print(f"[Lumbras] Extracting {arc.name}...")
            extracted = _extract_7z_pgns(arc, Path(tmp))
            for pgn in extracted:
                n = ingest_pgn_file(pgn, table, min_elo=min_elo, max_plies=max_plies)
                print(f"[Lumbras] {arc.name}/{pgn.name}: +{n:,} games (>= {min_elo})")
    return table


def ingest_twic_range(
    start_issue: int,
    end_issue: int,
    cache_dir: Path,
    min_elo: int = 2400,
    max_plies: int = 24,
    delay_sec: float = 0.6,
) -> PositionFreqTable:
    """Fetches & ingests TWIC weekly OTB zip archives using browser User-Agent (avoids HTTP 403)."""
    if requests is None:
        raise RuntimeError("requests is required for ingest_twic_range")
    cache_dir = Path(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    table = PositionFreqTable("b4_otb_twic")
    session = requests.Session()
    session.headers.update(TWIC_HEADERS)

    for issue in range(start_issue, end_issue + 1):
        zip_path = cache_dir / f"twic{issue}g.zip"
        if not zip_path.exists():
            url = f"https://theweekinchess.com/zips/twic{issue}g.zip"
            try:
                resp = session.get(url, timeout=30)
                if resp.status_code == 404:
                    print(f"[TWIC] #{issue}: 404 (not published yet)")
                    continue
                resp.raise_for_status()
                zip_path.write_bytes(resp.content)
                time.sleep(delay_sec)
            except Exception as exc:
                print(f"[TWIC] #{issue}: skipped ({exc})")
                continue

        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                pgn_names = [n for n in zf.namelist() if n.lower().endswith(".pgn")]
                for name in pgn_names:
                    with zf.open(name) as raw:
                        txt = io.TextIOWrapper(raw, encoding="utf-8", errors="ignore")
                        def pick(headers) -> List[Tuple[PositionFreqTable, int]]:
                            w_elo = _parse_elo(headers.get("WhiteElo", ""))
                            b_elo = _parse_elo(headers.get("BlackElo", ""))
                            if w_elo is None or b_elo is None:
                                return []
                            if w_elo < min_elo or b_elo < min_elo:
                                return []
                            return [(table, 1)]
                        n = _ingest_pgn_stream(txt, pick, max_plies=max_plies, progress_every=0)
                        if n:
                            print(f"[TWIC] #{issue} ({name}): +{n:,} games (>= {min_elo})")
        except Exception as exc:
            print(f"[TWIC] #{issue}: corrupt zip skipped ({exc})")
    return table


_FAST_PGN_COMMENT_RE = re.compile(r"\{[^}]*\}")
_FAST_PGN_MOVENUM_RE = re.compile(r"\d+\.+")
_FAST_PGN_RESULT_RE = re.compile(r"^(?:1-0|0-1|1/2-1/2|\*)$")


def _push_san_fast(board: "chess.Board", move_text: str, max_plies: int) -> Iterator[Tuple[str, str]]:
    """~5x faster than chess.pgn.read_game for flat Lichess PGN move strings (no variations)."""
    cleaned = _FAST_PGN_COMMENT_RE.sub(" ", move_text)
    cleaned = _FAST_PGN_MOVENUM_RE.sub(" ", cleaned)
    ply = 0
    for tok in cleaned.split():
        if ply >= max_plies:
            break
        if _FAST_PGN_RESULT_RE.match(tok):
            break
        if tok.startswith("$") or tok.startswith("(") or tok.endswith(")"):
            continue
        clean_tok = tok.rstrip("!?")
        if not clean_tok:
            continue
        try:
            mv = board.parse_san(clean_tok)
        except Exception:
            break
        yield normalize_fen(board.fen()), mv.uci()
        board.push(mv)
        ply += 1


def stream_lichess_pgn_zst(
    month: str,
    max_games_per_band: Optional[Dict[str, int]] = None,
    max_plies: int = 24,
    max_scanned_games: int = 12_000_000,
    checkpoint_dir: Optional[Path] = None,
    checkpoint_every: int = 2_000_000,
) -> Dict[str, PositionFreqTable]:
    """Single-pass streaming reader over `database.lichess.org` (zero full-file disk storage).

    Populates:
      - `b1` (1000-1400 Rapid)
      - `b2` (1400-1800 Rapid)
      - `b3` (1800-2200 Rapid)
      - `b4_blitz` (2500+ Blitz supplement for Band 4 — NEVER Rapid!)
    """
    if requests is None or zstandard is None:
        raise RuntimeError("requests and zstandard are required for stream_lichess_pgn_zst")
    if chess is None:
        raise RuntimeError("python-chess is required for stream_lichess_pgn_zst")

    caps = max_games_per_band or {
        "b1": 250_000,
        "b2": 250_000,
        "b3": 250_000,
        "b4_blitz": 25_000,
    }
    tables = {k: PositionFreqTable(k) for k in ("b1", "b2", "b3", "b4_blitz")}
    url = f"https://database.lichess.org/standard/lichess_db_standard_rated_{month}.pgn.zst"
    print(f"[Lichess] Streaming {url} (max_scanned_games={max_scanned_games:,}, caps={caps})")

    resp = requests.get(url, stream=True, timeout=60, headers={"User-Agent": TWIC_HEADERS["User-Agent"]})
    resp.raise_for_status()

    dctx = zstandard.ZstdDecompressor()
    reader = dctx.stream_reader(resp.raw)
    text_stream = io.TextIOWrapper(reader, encoding="utf-8", errors="ignore")

    seen = 0
    try:
        while True:
            if seen >= max_scanned_games:
                print(f"[Lichess] Reached max_scanned_games={max_scanned_games:,} — stopping cleanly!")
                break
            if all(tables[k].games_ingested >= caps.get(k, 0) for k in tables):
                print("[Lichess] All band game caps reached — stopping stream early!")
                break
            line = text_stream.readline()
            if not line:
                break
            if not line.startswith("[Event "):
                continue
            event = line.strip()
            headers: Dict[str, str] = {"Event": event[8:-2] if event.endswith('"]') else ""}
            while True:
                hline = text_stream.readline()
                if not hline:
                    break
                hs = hline.strip()
                if not hs:
                    break
                if hs.startswith("[") and hs.endswith('"]'):
                    sp = hs.find(" ")
                    if sp > 1:
                        k = hs[1:sp]
                        v = hs[sp + 2 : -2]
                        headers[k] = v

            # Decide target band BEFORE reading move text
            ev_name = headers.get("Event", "")
            target_key: Optional[str] = None
            w_elo = _parse_elo(headers.get("WhiteElo", ""))
            b_elo = _parse_elo(headers.get("BlackElo", ""))
            if w_elo is not None and b_elo is not None:
                avg_elo = (w_elo + b_elo) // 2
                if "Rated Rapid" in ev_name:
                    if 1000 <= avg_elo < 1400 and tables["b1"].games_ingested < caps.get("b1", 0):
                        target_key = "b1"
                    elif 1400 <= avg_elo < 1800 and tables["b2"].games_ingested < caps.get("b2", 0):
                        target_key = "b2"
                    elif 1800 <= avg_elo < 2200 and tables["b3"].games_ingested < caps.get("b3", 0):
                        target_key = "b3"
                elif "Rated Blitz" in ev_name:
                    if w_elo >= 2500 and b_elo >= 2500 and tables["b4_blitz"].games_ingested < caps.get("b4_blitz", 0):
                        target_key = "b4_blitz"

            # Read move body line(s)
            move_lines: List[str] = []
            while True:
                mline = text_stream.readline()
                if not mline or not mline.strip():
                    break
                move_lines.append(mline)

            seen += 1
            # Log progress BEFORE skipping so output never goes silent once b1/b2/b3 fill up.
            if seen % 200_000 == 0:
                counts = ", ".join(f"{k}={tables[k].games_ingested:,}" for k in tables)
                print(f"[Lichess] scanned {seen:,} games | {counts}", flush=True)

            if checkpoint_dir is not None and checkpoint_every > 0 and seen % checkpoint_every == 0:
                checkpoint_dir = Path(checkpoint_dir)
                checkpoint_dir.mkdir(parents=True, exist_ok=True)
                for k, tbl in tables.items():
                    tbl.save_json_gz(checkpoint_dir / f"ckpt_{k}.json.gz")
                print(f"[Lichess] checkpoint saved at {seen:,} games -> {checkpoint_dir}", flush=True)

            if target_key is None:
                continue
            wx2 = _result_to_white_score_x2(headers.get("Result", ""))
            if wx2 is None:
                continue
            pgn_text = " ".join(move_lines)
            board = chess.Board()
            tbl = tables[target_key]
            pushed = 0
            for norm, uci in _push_san_fast(board, pgn_text, max_plies):
                tbl.add_move(norm, uci, wx2)
                pushed += 1
            if pushed > 0:
                tbl.games_ingested += 1
    except KeyboardInterrupt:
        print(f"[Lichess] Interrupted at {seen:,} games — returning collected tables safely!", flush=True)
    finally:
        reader.close()
        resp.close()

    return tables


def ingest_user_backup_json(backup_path: Path, weight: int = 5, max_plies: int = 24) -> PositionFreqTable:
    """Blends the user's real Chess.com/Lichess opponents from an exported ELO GO UPP backup JSON."""
    if chess is None:
        raise RuntimeError("python-chess is required for ingest_user_backup_json")
    table = PositionFreqTable("user_opponents")
    data = json.loads(Path(backup_path).read_text(encoding="utf-8"))
    games = data.get("data", {}).get("games", []) if isinstance(data, dict) else []
    for g in games:
        pgn = g.get("pgn", "")
        wx2 = _result_to_white_score_x2(str(g.get("result", "")))
        if not pgn or wx2 is None:
            continue
        game = chess.pgn.read_game(io.StringIO(pgn))
        if game is None or game.headers.get("SetUp") == "1":
            continue
        board = game.board()
        for ply, mv in enumerate(game.mainline_moves()):
            if ply >= max_plies:
                break
            table.add_move(normalize_fen(board.fen()), mv.uci(), wx2, weight=weight)
            board.push(mv)
        table.games_ingested += 1
    return table


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Build Bands 1-4 human/master frequency tables")
    parser.add_argument("--out-dir", required=True, help="Output directory (e.g. Drive folder)")
    parser.add_argument("--lichess-month", default="2025-11")
    parser.add_argument("--lumbras-dir", default="")
    parser.add_argument("--twic-start", type=int, default=0)
    parser.add_argument("--twic-end", type=int, default=0)
    parser.add_argument("--user-backup", default="")
    parser.add_argument("--min-games", type=int, default=10)
    args = parser.parse_args(argv)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    tables = stream_lichess_pgn_zst(args.lichess_month)
    b4_otb = PositionFreqTable("b4_otb")
    if args.lumbras_dir:
        lum = ingest_lumbras_dir(Path(args.lumbras_dir), min_elo=2400)
        b4_otb.merge_from(lum)
    if args.twic_start and args.twic_end and args.twic_end >= args.twic_start:
        twic = ingest_twic_range(args.twic_start, args.twic_end, out_dir / "twic_cache", min_elo=2400)
        b4_otb.merge_from(twic)

    b4 = blend_tables(b4_otb, tables["b4_blitz"], primary_weight=0.65, secondary_weight=0.35, out_band_id="b4")

    if args.user_backup and Path(args.user_backup).exists():
        user_tbl = ingest_user_backup_json(Path(args.user_backup), weight=5)
        tables["b1"].merge_from(user_tbl)
        tables["b2"].merge_from(user_tbl)

    final_tables = {"b1": tables["b1"], "b2": tables["b2"], "b3": tables["b3"], "b4": b4}
    for bid, tbl in final_tables.items():
        tbl.prune(min_games=args.min_games)
        tbl.save_json_gz(out_dir / f"freq_{bid}.json.gz")
        n_bin = tbl.save_binary(out_dir / f"human-{bid}.bin", min_games=max(15, args.min_games))
        print(f"Saved {bid}: {tbl.summarize()} | binary_positions={n_bin:,}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
