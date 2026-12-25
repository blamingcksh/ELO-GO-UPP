"""Hard build validator for compiled ELO GO UPP opening repertoires."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

try:
    import chess  # type: ignore
except ImportError:  # pragma: no cover
    chess = None  # type: ignore


def _detect_cycle(nodes: Dict[str, Any]) -> bool:
    WHITE, GRAY, BLACK = 0, 1, 2
    color: Dict[str, int] = {k: WHITE for k in nodes}

    def dfs(u: str) -> bool:
        color[u] = GRAY
        node = nodes.get(u, {})
        nxt_keys: List[str] = []
        if node.get("kind") == "player":
            nxt = node.get("next")
            if isinstance(nxt, str):
                nxt_keys.append(nxt)
        else:
            children = node.get("children", {}) or {}
            if isinstance(children, dict):
                nxt_keys.extend(str(v) for v in children.values())
        for v in nxt_keys:
            if v not in color:
                continue
            if color[v] == GRAY:
                return True
            if color[v] == WHITE and dfs(v):
                return True
        color[u] = BLACK
        return False

    for k in nodes:
        if color[k] == WHITE and dfs(k):
            return True
    return False


def validate_repertoire(
    data: Dict[str, Any],
    strict_delta: float = 0.5,
    max_raw_bytes: int = 2_600_000,
) -> List[str]:
    """Returns a list of validation errors (empty list == PASSED)."""
    errors: List[str] = []

    if not isinstance(data, dict):
        return ["Repertoire payload must be a JSON object"]

    for field in ("schemaVersion", "id", "color", "root", "nodes", "bands"):
        if field not in data:
            errors.append(f"Missing required field: {field}")
    if errors:
        return errors

    nodes: Dict[str, Any] = data["nodes"]
    root_key: str = data["root"]
    if not isinstance(nodes, dict) or not nodes:
        return ["nodes must be a non-empty object"]
    if root_key not in nodes:
        errors.append(f"Root node {root_key!r} missing from nodes")

    raw_bytes = len(json.dumps(data, separators=(",", ":")).encode("utf-8"))
    if raw_bytes > max_raw_bytes:
        errors.append(f"Serialized payload too large: {raw_bytes} bytes > {max_raw_bytes}")

    if _detect_cycle(nodes):
        errors.append("DAG contains a cycle")

    for key, node in nodes.items():
        fen = node.get("fen", "")
        kind = node.get("kind")
        reach_map = node.get("reach", {}) or {}
        for band_id, rval in reach_map.items():
            if not isinstance(rval, (int, float)) or rval < -1e-6 or rval > 1.0001:
                errors.append(f"Node {key}: invalid reach[{band_id}]={rval}")

        board = None
        legal_set: Optional[Set[str]] = None
        if chess is not None and fen:
            try:
                board = chess.Board(fen)
                legal_set = {m.uci() for m in board.legal_moves}
            except Exception as exc:
                errors.append(f"Node {key}: invalid FEN {fen!r} ({exc})")

        if kind == "player":
            best = node.get("best", {}) or {}
            best_uci = best.get("uci", "")
            delta = best.get("deltaWin", 0.0)
            if not best_uci:
                errors.append(f"Player node {key}: missing best.uci")
            elif legal_set is not None and best_uci not in legal_set:
                errors.append(f"Player node {key}: illegal best move {best_uci}")

            if "sfDeltaWin" in best:
                sf_delta = best.get("sfDeltaWin")
                if not isinstance(sf_delta, (int, float)) or sf_delta > strict_delta + 1e-6:
                    errors.append(
                        f"Player node {key}: best move {best_uci} sfDeltaWin={sf_delta} exceeds strict_delta={strict_delta}"
                    )
                max_disagree = max(5.0, strict_delta)
                if not isinstance(delta, (int, float)) or delta > max_disagree + 1e-6:
                    errors.append(
                        f"Player node {key}: best move {best_uci} deltaWin={delta} exceeds max_disagree={max_disagree}"
                    )
            elif not isinstance(delta, (int, float)) or delta > strict_delta + 1e-6:
                errors.append(
                    f"Player node {key}: best move {best_uci} deltaWin={delta} exceeds strict_delta={strict_delta}"
                )

            pv = best.get("pv", [])
            if not isinstance(pv, list) or len(pv) < 2:
                is_terminal = False
                if isinstance(pv, list) and len(pv) == 1 and board is not None and best_uci and legal_set is not None and best_uci in legal_set:
                    b_term = board.copy()
                    b_term.push_uci(best_uci)
                    is_terminal = b_term.is_game_over()
                if not is_terminal:
                    errors.append(
                        f"Player node {key}: best move {best_uci} has short PV {pv!r} (unverified oracle output)"
                    )

            cp = best.get("cp")
            if isinstance(cp, (int, float)) and cp <= -200:
                errors.append(
                    f"Player node {key}: best move {best_uci} has losing eval cp={cp} <= -200"
                )

            for alt in node.get("alts", []) or []:
                alt_uci = alt.get("uci", "")
                if legal_set is not None and alt_uci not in legal_set:
                    errors.append(f"Player node {key}: illegal alt move {alt_uci}")
                alt_delta = alt.get("deltaWin", 0.0)
                if isinstance(alt_delta, (int, float)) and alt_delta > max(1.2, strict_delta) + 1e-6:
                    errors.append(f"Player node {key}: alt {alt_uci} deltaWin={alt_delta} too high")

            nxt = node.get("next")
            if nxt is not None and nxt not in nodes:
                errors.append(f"Player node {key}: dangling next node {nxt!r}")

        elif kind == "opponent":
            children: Dict[str, str] = node.get("children", {}) or {}
            cards: Dict[str, Any] = node.get("cards", {}) or {}
            probs: Dict[str, Dict[str, float]] = node.get("probs", {}) or {}

            overlap = set(children.keys()) & set(cards.keys())
            if overlap:
                errors.append(f"Opponent node {key}: moves in both children and cards: {sorted(overlap)[:5]}")

            for mu, target in children.items():
                if legal_set is not None and mu not in legal_set:
                    errors.append(f"Opponent node {key}: illegal child move {mu}")
                if target not in nodes:
                    errors.append(f"Opponent node {key}: dangling child target {target!r} for move {mu}")

            for mu, card in cards.items():
                if legal_set is not None and mu not in legal_set:
                    errors.append(f"Opponent node {key}: illegal card move {mu}")
                if not isinstance(card, (list, tuple)) or len(card) != 4:
                    errors.append(f"Opponent node {key}: card {mu} must be 4-tuple [reply, deltaTenths, tag, pv]")
                    continue
                reply_uci, _delta_t, tag_code, pv_str = card
                if not isinstance(tag_code, int) or tag_code < 0 or tag_code > 6:
                    errors.append(f"Opponent node {key}: card {mu} invalid tag_code={tag_code}")
                if board is not None and reply_uci:
                    try:
                        b2 = board.copy()
                        b2.push_uci(mu)
                        if not b2.is_game_over():
                            if chess.Move.from_uci(reply_uci) not in b2.legal_moves:
                                errors.append(f"Opponent node {key}: card {mu} illegal reply {reply_uci}")
                            if isinstance(pv_str, str) and pv_str.strip():
                                b3 = b2.copy()
                                for pm in pv_str.split():
                                    mv = chess.Move.from_uci(pm)
                                    if mv not in b3.legal_moves:
                                        errors.append(f"Opponent node {key}: card {mu} illegal PV move {pm}")
                                        break
                                    b3.push(mv)
                    except Exception as exc:
                        errors.append(f"Opponent node {key}: card {mu} check failed ({exc})")

            if legal_set is not None:
                covered = set(children.keys()) | set(cards.keys())
                missing = legal_set - covered
                if missing:
                    errors.append(
                        f"Opponent node {key}: missing {len(missing)} legal move(s), e.g. {sorted(missing)[:5]}"
                    )

            for band_id, pmap in probs.items():
                if isinstance(pmap, dict) and pmap:
                    total = sum(float(v) for v in pmap.values())
                    if total < 0.95 or total > 1.05:
                        errors.append(
                            f"Opponent node {key}: probs[{band_id}] sums to {total:.4f} (expected ~1.0)"
                        )
        else:
            errors.append(f"Node {key}: invalid kind {kind!r}")

    # Minimax blunder plunge check across player -> opponent -> player edges.
    for key, node in nodes.items():
        if node.get("kind") != "player":
            continue
        parent_cp = (node.get("best") or {}).get("cp")
        nxt = node.get("next")
        if not isinstance(parent_cp, (int, float)) or parent_cp < -50 or nxt not in nodes:
            continue
        opp_node = nodes[nxt]
        if opp_node.get("kind") != "opponent":
            continue
        for opp_mv, child_k in (opp_node.get("children") or {}).items():
            if child_k not in nodes or nodes[child_k].get("kind") != "player":
                continue
            child_cp = (nodes[child_k].get("best") or {}).get("cp")
            if isinstance(child_cp, (int, float)) and child_cp <= -150:
                errors.append(
                    f"Blunder plunge: player {key} (cp={parent_cp}) -> "
                    f"{(node.get('best') or {}).get('uci')} {opp_mv} -> {child_k} (cp={child_cp})"
                )

    return errors


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Validate compiled opening repertoire JSON")
    parser.add_argument("path", help="Path to rep-<id>.json")
    parser.add_argument("--strict-delta", type=float, default=0.5)
    parser.add_argument("--max-bytes", type=int, default=2_600_000)
    args = parser.parse_args(argv)

    p = Path(args.path)
    data = json.loads(p.read_text(encoding="utf-8"))
    errs = validate_repertoire(data, strict_delta=args.strict_delta, max_raw_bytes=args.max_bytes)
    if errs:
        print(f"VALIDATION FAILED ({len(errs)} error(s)):", file=sys.stderr)
        for e in errs[:50]:
            print(f"  - {e}", file=sys.stderr)
        return 1
    size_kb = p.stat().st_size / 1024
    print(f"VALIDATION PASSED: {p.name} ({len(data['nodes'])} nodes, {size_kb:.1f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
