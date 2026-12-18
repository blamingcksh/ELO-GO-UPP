import type { BaitDrillItem, Motif } from '../types';

export interface RawCorpusSeed {
  id: string;
  fen: string;
  pvUci: string[];
  rating: number;
  motifs: Motif[];
  title: string;
}

export const RAW_CORPUS_SEEDS: RawCorpusSeed[] = [
  {
    "id": "core-fork-01",
    "fen": "6k1/5p1p/4p3/4q3/3n4/2Q3P1/PP1N1P1P/6K1 b - - 3 37",
    "pvUci": [
      "d4e2",
      "g1f1",
      "e2c3"
    ],
    "rating": 1530,
    "motifs": [
      "endgame_technique",
      "fork"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-fork-02",
    "fen": "r2qk2r/pp2ppbp/1n1p2p1/3P4/2n5/2NBBP1P/PP3P2/R2QK2R w KQkq - 0 13",
    "pvUci": [
      "d3c4",
      "b6c4",
      "d1a4",
      "d8d7",
      "a4c4"
    ],
    "rating": 1655,
    "motifs": [
      "fork"
    ],
    "title": "Double Attack Fork"
  },
  {
    "id": "core-fork-03",
    "fen": "2r5/pR5p/5p1k/4p3/4R3/B4nPP/PP3P2/1K6 b - - 0 27",
    "pvUci": [
      "f3d2",
      "b1a1",
      "c8c1"
    ],
    "rating": 1511,
    "motifs": [
      "back_rank",
      "endgame_technique",
      "fork"
    ],
    "title": "Back-Rank Strike"
  },
  {
    "id": "core-fork-04",
    "fen": "rn3rk1/p5pp/3N4/4np1q/5Q2/1P6/PB1P1KP1/2R4R b - - 1 25",
    "pvUci": [
      "e5d3",
      "f2e3",
      "d3f4",
      "h1h5",
      "f4h5"
    ],
    "rating": 1089,
    "motifs": [
      "fork"
    ],
    "title": "Double Attack Fork"
  },
  {
    "id": "core-pin-01",
    "fen": "1r3k1r/pNqnppb1/6pn/2p3Np/7P/2P2Q2/PP3PP1/R1B1K2R w KQ - 3 16",
    "pvUci": [
      "g5e6",
      "f8g8",
      "e6c7"
    ],
    "rating": 1336,
    "motifs": [
      "pin"
    ],
    "title": "Pin Exploitation"
  },
  {
    "id": "core-pin-02",
    "fen": "2r1r1k1/2q4p/4pp1Q/p2p3R/3P4/2P4P/P4PP1/6K1 w - - 1 28",
    "pvUci": [
      "h6f6",
      "c7g7",
      "h5g5",
      "g7g5",
      "f6g5"
    ],
    "rating": 1412,
    "motifs": [
      "endgame_technique",
      "pin"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-pin-03",
    "fen": "5rk1/pp4p1/1n2pq2/2p4Q/2P4R/1Pr5/P5PP/4R1K1 w - - 2 30",
    "pvUci": [
      "h5h7",
      "g8f7",
      "e1f1"
    ],
    "rating": 1713,
    "motifs": [
      "pin"
    ],
    "title": "Pin Exploitation"
  },
  {
    "id": "core-pin-04",
    "fen": "2b2rk1/3pbppp/3r4/q7/2p5/6P1/PPQBPPBP/R3K2R b KQ - 3 16",
    "pvUci": [
      "d6d2",
      "c2d2",
      "e7b4",
      "d2b4",
      "a5b4"
    ],
    "rating": 1470,
    "motifs": [
      "pin",
      "tempo_sacrifice"
    ],
    "title": "Pin Exploitation"
  },
  {
    "id": "core-skewer-01",
    "fen": "7r/6k1/2b1Rp2/8/P1N3p1/5nP1/5P2/Q4K2 b - - 0 38",
    "pvUci": [
      "h8h1",
      "f1e2",
      "h1a1"
    ],
    "rating": 1455,
    "motifs": [
      "endgame_technique",
      "skewer"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-skewer-02",
    "fen": "1r5r/p3kp2/4p2p/4P3/R4Pp1/6P1/P1P4P/4K2R b K - 2 25",
    "pvUci": [
      "b8b1",
      "e1f2",
      "b1h1",
      "a4a7",
      "e7f8"
    ],
    "rating": 1121,
    "motifs": [
      "endgame_technique",
      "skewer"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-skewer-03",
    "fen": "6k1/r1b1q3/2p3p1/2Pp4/1P2p1n1/2B1P3/NQ6/2K4R w - - 2 37",
    "pvUci": [
      "h1h8",
      "g8f7",
      "h8h7",
      "f7e8",
      "h7e7"
    ],
    "rating": 1156,
    "motifs": [
      "skewer"
    ],
    "title": "Line Skewer"
  },
  {
    "id": "core-skewer-04",
    "fen": "r2q1rk1/pQ1nppNp/5np1/8/2p5/6P1/PB2PPBP/R4RK1 b - - 0 14",
    "pvUci": [
      "a8b8",
      "b7a7",
      "b8b2"
    ],
    "rating": 1588,
    "motifs": [
      "skewer"
    ],
    "title": "Line Skewer"
  },
  {
    "id": "core-discoveredattack-01",
    "fen": "2r2rk1/pbq1bppp/8/8/2p1N3/P1Bn2P1/2Q2PBP/1R3RK1 w - - 4 24",
    "pvUci": [
      "b1b7",
      "c7b7",
      "e4f6",
      "e7f6",
      "g2b7"
    ],
    "rating": 1687,
    "motifs": [
      "discovered_attack",
      "tempo_sacrifice"
    ],
    "title": "Discovered Strike"
  },
  {
    "id": "core-discoveredattack-02",
    "fen": "r3k2r/ppq1bppp/4pn2/2Ppn3/1P4bP/2P2N2/P3BPP1/RNBQ1RK1 w kq - 3 11",
    "pvUci": [
      "f3e5",
      "c7e5",
      "e2g4"
    ],
    "rating": 1569,
    "motifs": [
      "discovered_attack"
    ],
    "title": "Discovered Strike"
  },
  {
    "id": "core-discoveredattack-03",
    "fen": "7k/p5p1/5q1p/8/P1b5/3rQ1RP/6BK/8 w - - 7 43",
    "pvUci": [
      "e3e8",
      "c4g8",
      "g3d3"
    ],
    "rating": 1055,
    "motifs": [
      "deflection",
      "discovered_attack",
      "endgame_technique"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-discoveredattack-04",
    "fen": "5k2/p3pp2/7p/2Qp1P2/6q1/8/2K5/8 w - - 0 44",
    "pvUci": [
      "c5c8",
      "f8g7",
      "f5f6",
      "g7f6",
      "c8g4"
    ],
    "rating": 1069,
    "motifs": [
      "discovered_attack",
      "endgame_technique"
    ],
    "title": "Discovered Strike"
  },
  {
    "id": "core-deflection-01",
    "fen": "1rb3k1/q4rP1/4p2p/3p3p/3P1P2/2P5/2QK3P/3R2R1 w - - 1 30",
    "pvUci": [
      "c2h7",
      "g8h7",
      "g7g8q"
    ],
    "rating": 1034,
    "motifs": [
      "endgame_technique",
      "deflection",
      "king_hunt"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-deflection-02",
    "fen": "4rk1r/1pp2p2/p2p3p/3N4/3P2q1/8/PPP5/1K2Q1NR w - - 2 24",
    "pvUci": [
      "e1e8",
      "f8e8",
      "d5f6",
      "e8e7",
      "f6g4"
    ],
    "rating": 1325,
    "motifs": [
      "deflection",
      "fork",
      "tempo_sacrifice"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-deflection-03",
    "fen": "4Q3/2B3k1/4p2p/2P3p1/3P4/4p3/6PP/4qNK1 b - - 1 34",
    "pvUci": [
      "e1f2",
      "g1h1",
      "f2f1"
    ],
    "rating": 1124,
    "motifs": [
      "deflection",
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-deflection-04",
    "fen": "Q7/4ppbk/6pp/5q2/P3n3/4PNBP/1r3PP1/3R2K1 b - - 0 31",
    "pvUci": [
      "e4g3",
      "f2g3",
      "f5c2"
    ],
    "rating": 1528,
    "motifs": [
      "deflection"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-overloadeddefender-01",
    "fen": "1r5r/1R3pk1/4R3/5P2/2p5/2Pn1K2/7p/7N w - - 4 38",
    "pvUci": [
      "e6g6",
      "g7f8",
      "b7b8"
    ],
    "rating": 1741,
    "motifs": [
      "endgame_technique",
      "overloaded_defender",
      "pin"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-overloadeddefender-02",
    "fen": "6rk/1p6/p7/3N4/3Pp3/2PnP2p/P3KRrR/8 w - - 4 40",
    "pvUci": [
      "h2h3",
      "h8g7",
      "f2g2"
    ],
    "rating": 1273,
    "motifs": [
      "endgame_technique",
      "overloaded_defender"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-overloadeddefender-03",
    "fen": "3r1R2/4k3/p3p2p/1p6/3q4/2N5/P5rP/5R1K w - - 2 29",
    "pvUci": [
      "f1f7",
      "e7d6",
      "f8d8",
      "d6e5",
      "d8d4"
    ],
    "rating": 1172,
    "motifs": [
      "deflection",
      "endgame_technique",
      "overloaded_defender"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-overloadeddefender-04",
    "fen": "r4rk1/pbpp1ppp/1p3n2/3Pn3/4PR2/4B1P1/PqP1N1BP/R2Q2K1 w - - 0 14",
    "pvUci": [
      "e3d4",
      "b2a3",
      "d4e5"
    ],
    "rating": 1299,
    "motifs": [
      "overloaded_defender"
    ],
    "title": "Overloaded Defender"
  },
  {
    "id": "core-backrank-01",
    "fen": "rn2r1k1/ppp2ppp/3p4/4q3/4P3/4BQP1/P1P4P/R4RK1 w - - 4 18",
    "pvUci": [
      "f3f7",
      "g8h8",
      "f7f8",
      "e8f8",
      "f1f8"
    ],
    "rating": 1013,
    "motifs": [
      "back_rank",
      "king_hunt",
      "tempo_sacrifice"
    ],
    "title": "Back-Rank Strike"
  },
  {
    "id": "core-backrank-02",
    "fen": "1r3rk1/p5pp/1qp5/4R3/8/PPQ5/2P2PPP/4R1K1 b - - 0 21",
    "pvUci": [
      "b6f2",
      "g1h1",
      "f2f1",
      "e1f1",
      "f8f1"
    ],
    "rating": 1178,
    "motifs": [
      "back_rank",
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Back-Rank Strike"
  },
  {
    "id": "core-backrank-03",
    "fen": "7k/p4p1p/4rp2/4q3/3Q4/1P6/P4PPP/3R1K2 b - - 6 28",
    "pvUci": [
      "e5e2",
      "f1g1",
      "e2e1",
      "d1e1",
      "e6e1"
    ],
    "rating": 1186,
    "motifs": [
      "back_rank",
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Back-Rank Strike"
  },
  {
    "id": "core-backrank-04",
    "fen": "8/5pkp/2p3p1/2p1P3/5Q2/2Pq4/5PPP/1rR3K1 b - - 0 35",
    "pvUci": [
      "d3d1",
      "c1d1",
      "b1d1"
    ],
    "rating": 1364,
    "motifs": [
      "back_rank",
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Back-Rank Strike"
  },
  {
    "id": "core-hangingcapture-01",
    "fen": "r2qr1k1/b1p2ppp/p5n1/P1p1p3/4P1n1/B2P2Pb/3NBP1P/RN1QR1K1 w - - 0 17",
    "pvUci": [
      "e2g4",
      "h3g4",
      "d1g4"
    ],
    "rating": 1084,
    "motifs": [
      "hanging_capture"
    ],
    "title": "Loose Piece Capture"
  },
  {
    "id": "core-hangingcapture-02",
    "fen": "r3qrk1/2p2pp1/p2bpn1p/2ppN3/3P1Pb1/1PP1P1B1/P2N2PP/R2Q1RK1 w - - 1 15",
    "pvUci": [
      "e5g4",
      "f6g4",
      "d1g4"
    ],
    "rating": 1008,
    "motifs": [
      "hanging_capture"
    ],
    "title": "Loose Piece Capture"
  },
  {
    "id": "core-hangingcapture-03",
    "fen": "8/7p/4k3/pb1p1pPB/1n1P3P/N1p1P3/4K3/8 w - - 2 43",
    "pvUci": [
      "a3b5",
      "c3c2",
      "e2d2"
    ],
    "rating": 1100,
    "motifs": [
      "endgame_technique",
      "hanging_capture"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-hangingcapture-04",
    "fen": "r1b5/1p3kpQ/p1nBpn2/3p4/3P4/P1N5/1PP1B1qP/2K2R2 b - - 0 17",
    "pvUci": [
      "g2f1",
      "e2f1",
      "f6h7"
    ],
    "rating": 1712,
    "motifs": [
      "hanging_capture"
    ],
    "title": "Loose Piece Capture"
  },
  {
    "id": "core-quietattacksetup-01",
    "fen": "5r2/7P/5K2/8/2P2k2/P7/8/8 w - - 1 69",
    "pvUci": [
      "f6g7",
      "f8d8",
      "h7h8q",
      "d8h8",
      "g7h8"
    ],
    "rating": 1353,
    "motifs": [
      "endgame_technique",
      "quiet_attack_setup"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-quietattacksetup-02",
    "fen": "8/8/1Pk2p2/4p2p/2K5/5PP1/8/8 b - - 0 43",
    "pvUci": [
      "f6f5",
      "b6b7",
      "c6b7"
    ],
    "rating": 1515,
    "motifs": [
      "endgame_technique",
      "quiet_attack_setup"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-quietattacksetup-03",
    "fen": "8/5p2/4k3/6p1/4P1P1/3K4/8/8 b - - 6 56",
    "pvUci": [
      "e6e5",
      "d3e3",
      "f7f6",
      "e3f3",
      "e5d4"
    ],
    "rating": 1464,
    "motifs": [
      "endgame_technique",
      "quiet_attack_setup"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-quietattacksetup-04",
    "fen": "8/8/4k1p1/1p1p3p/pP3P1P/P1P2K2/8/8 b - - 4 52",
    "pvUci": [
      "e6f5",
      "f3e3",
      "f5g4"
    ],
    "rating": 1053,
    "motifs": [
      "endgame_technique",
      "quiet_attack_setup"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-zwischenzug-01",
    "fen": "2R2rk1/5ppp/3qpn2/n7/3P4/4rPPP/4N1B1/2Q2RK1 w - - 0 24",
    "pvUci": [
      "c8f8",
      "d6f8",
      "c1e3"
    ],
    "rating": 1180,
    "motifs": [
      "zwischenzug"
    ],
    "title": "In-Between Move"
  },
  {
    "id": "core-zwischenzug-02",
    "fen": "2r5/4k3/7p/p2R1p1n/P4P2/N7/5P1P/6K1 b - - 0 32",
    "pvUci": [
      "c8c1",
      "g1g2",
      "h5f4",
      "g2g3",
      "f4d5"
    ],
    "rating": 1124,
    "motifs": [
      "endgame_technique",
      "fork",
      "zwischenzug"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-zwischenzug-03",
    "fen": "r2qkb1r/pp3ppp/2p2n2/4n3/2B3b1/4PN2/PP3PPP/RNBQ1RK1 w kq - 0 9",
    "pvUci": [
      "d1d8",
      "a8d8",
      "f3e5"
    ],
    "rating": 1677,
    "motifs": [
      "zwischenzug"
    ],
    "title": "In-Between Move"
  },
  {
    "id": "core-zwischenzug-04",
    "fen": "8/8/q3k1pp/1p1p1p2/1b1P1P2/2Q1P2P/rB4P1/R5K1 w - - 0 35",
    "pvUci": [
      "a1a2",
      "a6a2",
      "c3b4"
    ],
    "rating": 1615,
    "motifs": [
      "endgame_technique",
      "zwischenzug"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-kinghunt-01",
    "fen": "4r3/1k6/pp3P2/1b5p/3R1p2/P1R2P2/1P4PP/6K1 b - - 0 35",
    "pvUci": [
      "e8e1",
      "g1f2",
      "e1f1"
    ],
    "rating": 1363,
    "motifs": [
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-kinghunt-02",
    "fen": "r1bq3r/pp1nbkp1/2p1p2p/8/2BP4/1PN3P1/P3QP1P/3R1RK1 w - - 0 20",
    "pvUci": [
      "e2e6",
      "f7f8",
      "e6f7"
    ],
    "rating": 1391,
    "motifs": [
      "king_hunt"
    ],
    "title": "King Attack"
  },
  {
    "id": "core-kinghunt-03",
    "fen": "5r1k/pp4pp/5p2/1BbQp1r1/7K/7P/1PP3P1/3R3R b - - 3 26",
    "pvUci": [
      "c5f2",
      "g2g3",
      "f2g3"
    ],
    "rating": 1018,
    "motifs": [
      "king_hunt"
    ],
    "title": "King Attack"
  },
  {
    "id": "core-kinghunt-04",
    "fen": "6nr/p4p1p/k1p5/1p6/1QN5/2P1P3/4KPqP/8 w - - 0 27",
    "pvUci": [
      "b4a5",
      "a6b7",
      "c4d6",
      "b7b8",
      "a5d8"
    ],
    "rating": 1152,
    "motifs": [
      "endgame_technique",
      "king_hunt"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-temposacrifice-01",
    "fen": "2r3k1/2r4p/4p1p1/1p1q1pP1/p2P1P1Q/P6R/4bB2/2R3K1 w - - 6 35",
    "pvUci": [
      "h4h7",
      "c7h7",
      "c1c8",
      "g8g7",
      "c8c7"
    ],
    "rating": 1749,
    "motifs": [
      "deflection",
      "king_hunt",
      "tempo_sacrifice"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-temposacrifice-02",
    "fen": "3r2k1/pR3pp1/8/5p1p/5q2/5n2/PP4R1/6QK w - - 0 30",
    "pvUci": [
      "g2g7",
      "g8h8",
      "g7h7",
      "h8h7",
      "b7f7"
    ],
    "rating": 1500,
    "motifs": [
      "deflection",
      "endgame_technique",
      "tempo_sacrifice"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-temposacrifice-03",
    "fen": "1k6/1b3pp1/pB1R4/1p2p1P1/1n2P3/1NK2P2/PPP4r/8 b - - 4 27",
    "pvUci": [
      "h2c2",
      "c3b4",
      "c2c4",
      "b4a3",
      "c4a4"
    ],
    "rating": 1746,
    "motifs": [
      "endgame_technique",
      "king_hunt",
      "tempo_sacrifice"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-temposacrifice-04",
    "fen": "r3k2r/pp3pp1/2ppq3/4p3/3bP3/P2P1QP1/1PP1N1PN/2R2R1K b kq - 1 22",
    "pvUci": [
      "h8h2",
      "h1h2",
      "e6h6",
      "f3h5",
      "h6h5"
    ],
    "rating": 1009,
    "motifs": [
      "deflection",
      "king_hunt",
      "tempo_sacrifice"
    ],
    "title": "Deflection Tactic"
  },
  {
    "id": "core-endgametechnique-01",
    "fen": "5rk1/1p3ppp/pq1Q1b2/8/8/1P3N2/P4PPP/3R2K1 b - - 3 27",
    "pvUci": [
      "f8d8",
      "d6d8",
      "f6d8"
    ],
    "rating": 1529,
    "motifs": [
      "endgame_technique"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-endgametechnique-02",
    "fen": "8/5R2/1p2P3/p4r2/P6p/1P3Pk1/4K3/8 b - - 2 64",
    "pvUci": [
      "f5e5",
      "e2f1",
      "e5e6"
    ],
    "rating": 1383,
    "motifs": [
      "endgame_technique"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-endgametechnique-03",
    "fen": "2Q2bk1/5p1p/p5p1/2p3P1/4B3/7P/qPr2P2/2K4R w - - 0 33",
    "pvUci": [
      "e4c2",
      "a2a1",
      "c2b1"
    ],
    "rating": 1476,
    "motifs": [
      "endgame_technique"
    ],
    "title": "Endgame Conversion"
  },
  {
    "id": "core-endgametechnique-04",
    "fen": "8/8/1p6/k7/P7/1KR4r/8/8 b - - 27 64",
    "pvUci": [
      "h3c3",
      "b3c3",
      "a5a4",
      "c3b2",
      "a4b4"
    ],
    "rating": 1565,
    "motifs": [
      "endgame_technique"
    ],
    "title": "Endgame Conversion"
  }
];

export const BAIT_DRILLS: BaitDrillItem[] = [
  {
    "id": "bait-01",
    "fen": "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3",
    "title": "Premature Ng5 Bait?",
    "temptingUci": "f3g5",
    "isSound": false,
    "refutationPvUci": [
      "d8g5"
    ],
    "explanation": "Black simply captures the knight on g5 with the queen! There is no Bishop on c4 or Queen battery—pure hope chess.",
    "rating": 850
  },
  {
    "id": "bait-02",
    "fen": "r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
    "title": "Scholar Checkmate Threat?",
    "temptingUci": "f3f7",
    "isSound": true,
    "refutationPvUci": [
      "f3f7"
    ],
    "explanation": "Clean mate! f7 is only defended by the Black king and White has Queen + Bishop battery.",
    "rating": 800
  },
  {
    "id": "bait-03",
    "fen": "r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQkq - 0 5",
    "title": "Tempting Bxf7+ Sacrifice?",
    "temptingUci": "c4f7",
    "isSound": false,
    "refutationPvUci": [
      "e8f7",
      "f3g5",
      "f7g8"
    ],
    "explanation": "After Kxf7 Ng5+ Kg8, White has zero follow-up because d3 blocks the queen and the dark-squared bishop cannot join.",
    "rating": 1200
  },
  {
    "id": "bait-04",
    "fen": "2r3k1/5ppp/8/4R3/8/8/5PPP/4R1K1 w - - 0 30",
    "title": "Back Rank Re8+ Kill?",
    "temptingUci": "e5e8",
    "isSound": true,
    "refutationPvUci": [
      "e5e8",
      "c8e8",
      "e1e8"
    ],
    "explanation": "Completely winning! Doubled rooks force mate on e8.",
    "rating": 980
  },
  {
    "id": "bait-05",
    "fen": "r1b1k1nr/ppppqppp/2n5/2b1p3/2B1P3/5Q2/PPPP1PPP/RNB1K1NR w KQkq - 4 5",
    "title": "Tunnel-Vision Qxf7+?",
    "temptingUci": "f3f7",
    "isSound": false,
    "refutationPvUci": [
      "e7f7"
    ],
    "explanation": "Tunnel vision! Black’s queen on e7 quietly defends f7—Qxf7+ simply hangs your queen to Qxf7.",
    "rating": 900
  },
  {
    "id": "bait-06",
    "fen": "5r1k/pQR3pp/5rp1/3B4/q2n4/7P/P4PP1/5RK1 b - - 4 30",
    "title": "Loose Piece Capture (Ne2+)?",
    "temptingUci": "d4e2",
    "isSound": true,
    "refutationPvUci": [
      "d4e2",
      "g1h2",
      "a4f4"
    ],
    "explanation": "Ne2+ is completely sound — it drives the winning loose piece capture.",
    "rating": 1256
  },
  {
    "id": "bait-07",
    "fen": "r1bqk2r/ppp2ppp/2n2n2/2bpp3/2B1P3/2P2N2/PP1P1PPP/RNBQK2R w KQkq - 0 6",
    "title": "Greedy Nxe5 Center Grab?",
    "temptingUci": "f3e5",
    "isSound": false,
    "refutationPvUci": [
      "c6e5",
      "d2d4",
      "e5c4"
    ],
    "explanation": "Black recaptures 1...Nxe5 and after 2. d4 plays 2...Nxc4!, capturing your bishop first and staying a full piece ahead after 3. dxc5.",
    "rating": 1300
  },
  {
    "id": "bait-08",
    "fen": "8/6pk/7p/2pq4/3p4/5PP1/P3QK1P/8 w - - 2 41",
    "title": "Endgame Conversion (Qe4+)?",
    "temptingUci": "e2e4",
    "isSound": true,
    "refutationPvUci": [
      "e2e4",
      "d5e4",
      "f3e4"
    ],
    "explanation": "Qe4+ is completely sound — it drives the winning endgame conversion.",
    "rating": 1473
  },
  {
    "id": "bait-09",
    "fen": "2r3k1/5ppp/7r/4R3/8/8/5PPP/6K1 w - - 0 30",
    "title": "Single-Rook Re8+ Hope Chess?",
    "temptingUci": "e5e8",
    "isSound": false,
    "refutationPvUci": [
      "c8e8"
    ],
    "explanation": "You forgot the second rook! Rxe8+ simply drops your rook to Rxe8.",
    "rating": 900
  },
  {
    "id": "bait-10",
    "fen": "r2qk2r/ppp2pp1/2npb2p/3np3/2B1P3/P2P1N1P/1PPQ1PP1/R3K2R w KQkq - 0 11",
    "title": "Double Attack Fork (exd5)?",
    "temptingUci": "e4d5",
    "isSound": true,
    "refutationPvUci": [
      "e4d5",
      "e6d5",
      "c4d5"
    ],
    "explanation": "exd5 is completely sound — it drives the winning double attack fork.",
    "rating": 1120
  },
  {
    "id": "bait-11",
    "fen": "r6k/pp2r2p/4Rp1Q/3p4/8/1N1P2b1/PqP3PP/7K w - - 0 25",
    "title": "Tempting Rxf6?",
    "temptingUci": "e6f6",
    "isSound": false,
    "refutationPvUci": [
      "e7e1",
      "f6f1",
      "e1f1"
    ],
    "explanation": "Trap! After Rxf6, opponent punishes with Re1+ and seizes a winning advantage.",
    "rating": 1811
  },
  {
    "id": "bait-12",
    "fen": "3rr1k1/1R3ppp/8/2p5/q1Qp1B2/6P1/P1R2P1P/6K1 b - - 4 28",
    "title": "Double Attack Fork (Re1+)?",
    "temptingUci": "e8e1",
    "isSound": true,
    "refutationPvUci": [
      "e8e1",
      "g1g2",
      "a4c6"
    ],
    "explanation": "Re1+ is completely sound — it drives the winning double attack fork.",
    "rating": 1268
  },
  {
    "id": "bait-13",
    "fen": "5rk1/p5p1/3bRr1p/1Pp4q/3p4/1P1Q1N2/P4PPP/4R1K1 b - - 0 22",
    "title": "Tempting Bxh2+?",
    "temptingUci": "d6h2",
    "isSound": false,
    "refutationPvUci": [
      "f3h2",
      "f6f2",
      "e6e2"
    ],
    "explanation": "Trap! After Bxh2+, opponent punishes with Nxh2 and seizes a winning advantage.",
    "rating": 2048
  },
  {
    "id": "bait-14",
    "fen": "r1bqkb1r/1p1npp1p/p2p1np1/6B1/2PN4/3BP3/PP3PPP/RN1QK2R b KQkq - 0 8",
    "title": "Double Attack Fork (Qa5+)?",
    "temptingUci": "d8a5",
    "isSound": true,
    "refutationPvUci": [
      "d8a5",
      "b1c3",
      "a5g5"
    ],
    "explanation": "Qa5+ is completely sound — it drives the winning double attack fork.",
    "rating": 1191
  },
  {
    "id": "bait-15",
    "fen": "8/7R/8/5p2/4bk1P/8/2r5/5KR1 b - - 8 51",
    "title": "Tempting Bg2+?",
    "temptingUci": "e4g2",
    "isSound": false,
    "refutationPvUci": [
      "g1g2",
      "c2c1",
      "f1f2"
    ],
    "explanation": "Trap! After Bg2+, opponent punishes with Rxg2 and seizes a winning advantage.",
    "rating": 2167
  },
  {
    "id": "bait-16",
    "fen": "4rb2/4N3/P2P2k1/4K2p/4P1p1/3r4/R7/5R2 b - - 2 52",
    "title": "Endgame Conversion (Bxe7)?",
    "temptingUci": "f8e7",
    "isSound": true,
    "refutationPvUci": [
      "f8e7",
      "d6e7",
      "e8e7"
    ],
    "explanation": "Bxe7 is completely sound — it drives the winning endgame conversion.",
    "rating": 1337
  },
  {
    "id": "bait-17",
    "fen": "r4rk1/5ppp/1np2q2/p1b5/2p1B3/P7/1P3PPP/R1BQ1RK1 w - - 2 18",
    "title": "Tempting Bxc6?",
    "temptingUci": "e4c6",
    "isSound": false,
    "refutationPvUci": [
      "f6c6",
      "c1e3",
      "c5e3"
    ],
    "explanation": "Trap! After Bxc6, opponent punishes with Qxc6 and seizes a winning advantage.",
    "rating": 1797
  },
  {
    "id": "bait-18",
    "fen": "r5k1/2B2pp1/1P2p1p1/r2q4/3Pp3/R6P/5PP1/1R4K1 w - - 0 33",
    "title": "Endgame Conversion (Rxa5)?",
    "temptingUci": "a3a5",
    "isSound": true,
    "refutationPvUci": [
      "a3a5",
      "a8a5",
      "b6b7"
    ],
    "explanation": "Rxa5 is completely sound — it drives the winning endgame conversion.",
    "rating": 1643
  },
  {
    "id": "bait-19",
    "fen": "5R2/1p6/p1p1k3/2P1r3/2K3p1/2P1p1P1/1P5P/8 w - - 2 45",
    "title": "Tempting Rf6+?",
    "temptingUci": "f8f6",
    "isSound": false,
    "refutationPvUci": [
      "e6f6",
      "c4b3",
      "e3e2"
    ],
    "explanation": "Trap! After Rf6+, opponent punishes with Kxf6 and seizes a winning advantage.",
    "rating": 1903
  },
  {
    "id": "bait-20",
    "fen": "7k/5Qp1/7p/8/q6P/8/5PP1/3r1RK1 b - - 0 33",
    "title": "Deflection Tactic (Rxf1+)?",
    "temptingUci": "d1f1",
    "isSound": true,
    "refutationPvUci": [
      "d1f1",
      "g1f1",
      "a4d1"
    ],
    "explanation": "Rxf1+ is completely sound — it drives the winning deflection tactic.",
    "rating": 1132
  },
  {
    "id": "bait-21",
    "fen": "6k1/5p2/4p3/P1B5/2P4P/4Pnp1/Rb2r3/5K2 w - - 0 34",
    "title": "Tempting Rxb2?",
    "temptingUci": "a2b2",
    "isSound": false,
    "refutationPvUci": [
      "e2b2",
      "e3e4",
      "g3g2"
    ],
    "explanation": "Trap! After Rxb2, opponent punishes with Rxb2 and seizes a winning advantage.",
    "rating": 2056
  },
  {
    "id": "bait-22",
    "fen": "r1bqk2r/pp1np1bp/2p5/3pNp2/3P1B2/4P3/PPP2PPP/R2QK2R w KQkq - 0 11",
    "title": "King Attack (Qh5+)?",
    "temptingUci": "d1h5",
    "isSound": true,
    "refutationPvUci": [
      "d1h5",
      "e8f8",
      "h5f7"
    ],
    "explanation": "Qh5+ is completely sound — it drives the winning king attack.",
    "rating": 1121
  },
  {
    "id": "bait-23",
    "fen": "6k1/1p4p1/1p3p1p/2r1p3/2n5/r3PN2/2RnNPPP/2R3K1 w - - 0 33",
    "title": "Tempting Nxe5?",
    "temptingUci": "f3e5",
    "isSound": false,
    "refutationPvUci": [
      "f6e5",
      "h2h3",
      "e5e4"
    ],
    "explanation": "Trap! After Nxe5, opponent punishes with fxe5 and seizes a winning advantage.",
    "rating": 1890
  },
  {
    "id": "bait-24",
    "fen": "4rrk1/pB4pp/2N2p2/2p5/6b1/1PN3P1/P1P2P1P/4RK2 b - - 0 21",
    "title": "Deflection Tactic (Bh3+)?",
    "temptingUci": "g4h3",
    "isSound": true,
    "refutationPvUci": [
      "g4h3",
      "f1g1",
      "e8e1"
    ],
    "explanation": "Bh3+ is completely sound — it drives the winning deflection tactic.",
    "rating": 1282
  },
  {
    "id": "bait-25",
    "fen": "r4rk1/p3ppbp/Pp1q1np1/3PpbB1/2B5/2N2P2/1PPQ2PP/3RR1K1 b - - 0 18",
    "title": "Tempting Qxd5?",
    "temptingUci": "d6d5",
    "isSound": false,
    "refutationPvUci": [
      "c4d5",
      "a8c8",
      "e1e3"
    ],
    "explanation": "Trap! After Qxd5, opponent punishes with Bxd5 and seizes a winning advantage.",
    "rating": 989
  },
  {
    "id": "bait-26",
    "fen": "r1b2rk1/5pp1/p3p1B1/1p1p2p1/3q4/P7/1PQ2PK1/7R w - - 4 29",
    "title": "Discovered Strike (Bh7+)?",
    "temptingUci": "g6h7",
    "isSound": true,
    "refutationPvUci": [
      "g6h7",
      "g8h8",
      "h7g8"
    ],
    "explanation": "Bh7+ is completely sound — it drives the winning discovered strike.",
    "rating": 1415
  },
  {
    "id": "bait-27",
    "fen": "k1r1b3/p1r1nppp/Bp1qpn2/2Np4/1P1P4/PQR1PN2/5PPP/2R3K1 b - - 1 19",
    "title": "Tempting Rxc5?",
    "temptingUci": "c7c5",
    "isSound": false,
    "refutationPvUci": [
      "b4c5",
      "d6d8",
      "a6c8"
    ],
    "explanation": "Trap! After Rxc5, opponent punishes with bxc5 and seizes a winning advantage.",
    "rating": 1780
  },
  {
    "id": "bait-28",
    "fen": "4r1k1/p6p/2Q2pp1/5b2/1P6/2P5/P2rqPPP/R1KR4 w - - 0 26",
    "title": "Loose Piece Capture (Rxd2)?",
    "temptingUci": "d1d2",
    "isSound": true,
    "refutationPvUci": [
      "d1d2",
      "e2e1",
      "d2d1"
    ],
    "explanation": "Rxd2 is completely sound — it drives the winning loose piece capture.",
    "rating": 1150
  },
  {
    "id": "bait-29",
    "fen": "8/4R3/p4kpp/3B4/5q2/8/5P1P/6K1 w - - 6 41",
    "title": "Tempting Re6+?",
    "temptingUci": "e7e6",
    "isSound": false,
    "refutationPvUci": [
      "f6g7",
      "e6e3",
      "a6a5"
    ],
    "explanation": "Trap! After Re6+, opponent punishes with Kg7 and seizes a winning advantage.",
    "rating": 1299
  },
  {
    "id": "bait-30",
    "fen": "1r3rk1/5p1p/3qp3/p2pRp2/3P2P1/2P5/P2Q3P/4R1K1 w - - 0 21",
    "title": "Endgame Conversion (Qg5+)?",
    "temptingUci": "d2g5",
    "isSound": true,
    "refutationPvUci": [
      "d2g5",
      "g8h8",
      "g5f6"
    ],
    "explanation": "Qg5+ is completely sound — it drives the winning endgame conversion.",
    "rating": 1204
  },
  {
    "id": "bait-31",
    "fen": "7r/p4pk1/1pp3p1/8/6q1/4Q3/PP1R1P1r/5KN1 w - - 0 39",
    "title": "Tempting Qd4+?",
    "temptingUci": "e3d4",
    "isSound": false,
    "refutationPvUci": [
      "g4d4",
      "d2d4",
      "a7a5"
    ],
    "explanation": "Trap! After Qd4+, opponent punishes with Qxd4 and seizes a winning advantage.",
    "rating": 2185
  },
  {
    "id": "bait-32",
    "fen": "q5k1/Pr1Q1pp1/5bb1/3p4/8/3pB2P/5PP1/R5K1 w - - 2 32",
    "title": "Endgame Conversion (Qxb7)?",
    "temptingUci": "d7b7",
    "isSound": true,
    "refutationPvUci": [
      "d7b7",
      "a8b7",
      "a7a8q"
    ],
    "explanation": "Qxb7 is completely sound — it drives the winning endgame conversion.",
    "rating": 1140
  },
  {
    "id": "bait-33",
    "fen": "rn1qrk2/ppp3pQ/3p1pP1/3Pp3/2P1P3/8/PP3PP1/R1B1K3 w Q - 3 17",
    "title": "Tempting Qg8+?",
    "temptingUci": "h7g8",
    "isSound": false,
    "refutationPvUci": [
      "f8g8",
      "a2a3",
      "g8f8"
    ],
    "explanation": "Trap! After Qg8+, opponent punishes with Kxg8 and seizes a winning advantage.",
    "rating": 927
  },
  {
    "id": "bait-34",
    "fen": "8/2p5/1p1pNPk1/p1nP4/P1P2K2/8/8/8 b - - 3 48",
    "title": "Endgame Conversion (Nxe6+)?",
    "temptingUci": "c5e6",
    "isSound": true,
    "refutationPvUci": [
      "c5e6",
      "d5e6",
      "g6f6"
    ],
    "explanation": "Nxe6+ is completely sound — it drives the winning endgame conversion.",
    "rating": 1518
  },
  {
    "id": "bait-35",
    "fen": "r3kbnr/ppp1qppp/2n5/1B1pP3/5B2/4PQ2/PPP2PPP/RN2K2R b KQkq - 2 7",
    "title": "Tempting Qxe5?",
    "temptingUci": "e7e5",
    "isSound": false,
    "refutationPvUci": [
      "f4e5",
      "h7h5",
      "e5c7"
    ],
    "explanation": "Trap! After Qxe5, opponent punishes with Bxe5 and seizes a winning advantage.",
    "rating": 1561
  },
  {
    "id": "bait-36",
    "fen": "1k5r/ppp4p/2p5/4bQp1/4P3/6P1/Pq1rKPBP/2RR4 w - - 0 23",
    "title": "Loose Piece Capture (Rxd2)?",
    "temptingUci": "d1d2",
    "isSound": true,
    "refutationPvUci": [
      "d1d2",
      "b2c1",
      "f5e5"
    ],
    "explanation": "Rxd2 is completely sound — it drives the winning loose piece capture.",
    "rating": 1165
  }
];
