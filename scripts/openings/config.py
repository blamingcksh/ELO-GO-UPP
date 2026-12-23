"""Configuration, 4-band profiles (incl. 2500+ Master/GM), and starter GM repertoires."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Literal, Optional, Tuple

Color = Literal["w", "b"]
BandId = Literal["b1", "b2", "b3", "b4"]
SpanishChoice = Literal["marshall", "berlin"]

# Deviation tag codes packed into compact response-card tuples:
# cards[uci] = [reply_uci, delta_win_tenths, tag_code, pv_str]
TAG_CODES: Dict[str, int] = {
    "OFFBEAT_SOUND": 0,
    "HANGS_MATERIAL": 1,
    "EARLY_QUEEN": 2,
    "PREMATURE_ATTACK": 3,
    "PAWN_GRAB": 4,
    "GAMBIT": 5,
    "PASSIVE": 6,
}
TAG_NAMES: Dict[int, str] = {v: k for k, v in TAG_CODES.items()}

# Browser User-Agent required by TWIC (theweekinchess.com returns HTTP 403 to default Python clients).
TWIC_HEADERS: Dict[str, str] = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/zip,application/octet-stream,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://theweekinchess.com/twic",
}


@dataclass(frozen=True)
class BandProfile:
    id: BandId
    label: str
    elo_min: int
    elo_max: int
    source: str
    sparse_fallback: str
    delta_max_win_pct: float
    alt_max_win_pct: float
    sf_depth: int
    sf_multipv: int
    lc0_nodes: int
    lc0_tiebreak_nodes: int
    tiebreak_gap_win_pct: float
    only_move_alpha: float
    memory_lambda: float
    transposition_tau: float
    structure_sigma: float
    default_budget: int
    min_games_for_freq: int
    main_branch_mass: float
    main_branch_min_prob: float
    response_screen_nodes: int
    response_deep_lc0_nodes: int
    response_deep_sf_depth: int


BAND_PROFILES: Dict[BandId, BandProfile] = {
    "b1": BandProfile(
        id="b1",
        label="1000-1400 Rapid",
        elo_min=1000,
        elo_max=1400,
        source="lichess_rapid_and_user_games",
        sparse_fallback="maia2",
        delta_max_win_pct=1.0,
        alt_max_win_pct=1.2,
        sf_depth=22,
        sf_multipv=5,
        lc0_nodes=4000,
        lc0_tiebreak_nodes=12000,
        tiebreak_gap_win_pct=0.35,
        only_move_alpha=0.05,
        memory_lambda=0.08,
        transposition_tau=0.45,
        structure_sigma=0.30,
        default_budget=250,
        min_games_for_freq=30,
        main_branch_mass=0.90,
        main_branch_min_prob=0.03,
        response_screen_nodes=1,
        response_deep_lc0_nodes=1500,
        response_deep_sf_depth=14,
    ),
    "b2": BandProfile(
        id="b2",
        label="1400-1800 Rapid",
        elo_min=1400,
        elo_max=1800,
        source="lichess_rapid_and_user_games",
        sparse_fallback="maia2",
        delta_max_win_pct=1.0,
        alt_max_win_pct=1.2,
        sf_depth=24,
        sf_multipv=5,
        lc0_nodes=6000,
        lc0_tiebreak_nodes=18000,
        tiebreak_gap_win_pct=0.30,
        only_move_alpha=0.12,
        memory_lambda=0.07,
        transposition_tau=0.40,
        structure_sigma=0.25,
        default_budget=350,
        min_games_for_freq=35,
        main_branch_mass=0.90,
        main_branch_min_prob=0.03,
        response_screen_nodes=1,
        response_deep_lc0_nodes=2000,
        response_deep_sf_depth=15,
    ),
    "b3": BandProfile(
        id="b3",
        label="1800-2200 Rapid",
        elo_min=1800,
        elo_max=2200,
        source="lichess_rapid",
        sparse_fallback="maia2",
        delta_max_win_pct=0.75,
        alt_max_win_pct=1.0,
        sf_depth=24,
        sf_multipv=5,
        lc0_nodes=6000,
        lc0_tiebreak_nodes=20000,
        tiebreak_gap_win_pct=0.25,
        only_move_alpha=0.25,
        memory_lambda=0.06,
        transposition_tau=0.35,
        structure_sigma=0.20,
        default_budget=500,
        min_games_for_freq=40,
        main_branch_mass=0.90,
        main_branch_min_prob=0.03,
        response_screen_nodes=1,
        response_deep_lc0_nodes=2000,
        response_deep_sf_depth=16,
    ),
    "b4": BandProfile(
        id="b4",
        label="2500+ Master/GM",
        elo_min=2500,
        elo_max=3500,
        source="otb_2400_plus_and_lichess_blitz_2500",
        sparse_fallback="lc0_policy_sf_softmax",
        delta_max_win_pct=0.5,
        alt_max_win_pct=0.5,
        sf_depth=25,
        sf_multipv=5,
        lc0_nodes=8000,
        lc0_tiebreak_nodes=25000,
        tiebreak_gap_win_pct=0.25,
        only_move_alpha=0.45,
        memory_lambda=0.04,
        transposition_tau=0.35,
        structure_sigma=0.18,
        default_budget=500,
        min_games_for_freq=25,
        main_branch_mass=0.90,
        main_branch_min_prob=0.03,
        response_screen_nodes=1,
        response_deep_lc0_nodes=2000,
        response_deep_sf_depth=16,
    ),
}


@dataclass(frozen=True)
class RepertoireSpec:
    id: str
    name: str
    color: Color
    description: str
    budget: int = 500
    max_plies: int = 24
    primary_band: BandId = "b4"
    # List of SAN move sequences ending on the player's forced/preferred repertoire move.
    # The compiler verifies each locked spine is within delta_max_win_pct and logs warnings if not.
    locked_spines: List[Tuple[str, ...]] = field(default_factory=list)
    root_moves: Tuple[str, ...] = ()
    spanish_choice: Optional[SpanishChoice] = None


def build_black_e5_spec(spanish_choice: SpanishChoice = "marshall", budget: int = 500) -> RepertoireSpec:
    """Black vs 1.e4: 1...e5 (Two Knights vs 3.Bc4; Marshall or Berlin vs 3.Bb5 — no Petroff)."""
    spines: List[Tuple[str, ...]] = [
        ("e4", "e5"),
        ("e4", "e5", "Nf3", "Nc6"),
        ("e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6"),
        ("e4", "e5", "Nf3", "Nc6", "d4", "exd4"),
        ("e4", "e5", "Nf3", "Nc6", "Nc3", "Nf6"),
        ("e4", "e5", "Nc3", "Nf6"),
        ("e4", "e5", "Bc4", "Nf6"),
        ("e4", "e5", "f4", "d5"),
    ]
    if spanish_choice == "berlin":
        spines.extend([
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6"),
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6", "O-O", "Nxe4"),
        ])
        desc = "1...e5: Two Knights vs Italian + Berlin Defense vs Ruy Lopez (Petroff skipped)."
    else:
        spines.extend([
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "a6"),
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6"),
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7"),
            ("e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6", "O-O", "Be7", "Re1", "b5", "Bb3", "O-O", "c3", "d5"),
        ])
        desc = "1...e5: Two Knights vs Italian + Marshall Attack vs Ruy Lopez (Petroff skipped)."

    return RepertoireSpec(
        id="black-e5-two-knights-berlin",
        name="Black 1...e5 (Two Knights & Spanish)",
        color="b",
        description=desc,
        budget=budget,
        max_plies=24,
        primary_band="b4",
        locked_spines=spines,
        root_moves=("e4",),
        spanish_choice=spanish_choice,
    )


REPERTOIRE_SPECS: Dict[str, RepertoireSpec] = {
    "white-e4-compact": RepertoireSpec(
        id="white-e4-compact",
        name="White 1.e4 Compact GM",
        color="w",
        description=(
            "Mainline Italian (c3+d3) + Rossolimo/Moscow vs Sicilian + "
            "Tarrasch French + Two Knights Caro-Kann."
        ),
        budget=500,
        max_plies=24,
        primary_band="b4",
        root_moves=(),
        locked_spines=[
            ("e4",),
            # Mainline Italian (c3 + d3)
            ("e4", "e5", "Nf3"),
            ("e4", "e5", "Nf3", "Nc6", "Bc4"),
            ("e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3"),
            ("e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6", "d3"),
            ("e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "d3"),
            # Rossolimo / Moscow vs Sicilian
            ("e4", "c5", "Nf3"),
            ("e4", "c5", "Nf3", "Nc6", "Bb5"),
            ("e4", "c5", "Nf3", "d6", "Bb5+"),
            # Tarrasch French
            ("e4", "e6", "d4"),
            ("e4", "e6", "d4", "d5", "Nd2"),
            # Two Knights Caro-Kann
            ("e4", "c6", "Nf3"),
            ("e4", "c6", "Nf3", "d5", "Nc3"),
            # Scandinavian mainline
            ("e4", "d5", "exd5"),
        ],
    ),
    "black-e5-two-knights-berlin": build_black_e5_spec(spanish_choice="marshall", budget=500),
    "black-d4-nimzo-qgd-ragozin": RepertoireSpec(
        id="black-d4-nimzo-qgd-ragozin",
        name="Black Nimzo-Indian + QGD/Ragozin",
        color="b",
        description="Universal GM complex vs 1.d4, 1.c4, and 1.Nf3 (Nimzo + Ragozin + Catalan/London answers).",
        budget=500,
        max_plies=24,
        primary_band="b4",
        root_moves=("d4", "c4", "Nf3"),
        locked_spines=[
            ("d4", "Nf6"),
            ("d4", "Nf6", "c4", "e6"),
            # Nimzo-Indian
            ("d4", "Nf6", "c4", "e6", "Nc3", "Bb4"),
            # QGD / Ragozin
            ("d4", "Nf6", "c4", "e6", "Nf3", "d5"),
            ("d4", "Nf6", "c4", "e6", "Nf3", "d5", "Nc3", "Bb4"),
            # Catalan answer
            ("d4", "Nf6", "c4", "e6", "g3", "d5"),
            ("d4", "Nf6", "c4", "e6", "g3", "d5", "Bg2", "Bb4+"),
            # London answer
            ("d4", "Nf6", "Bf4", "d5"),
            # Flank transpositions
            ("c4", "e6"),
            ("Nf3", "Nf6"),
        ],
    ),
}
