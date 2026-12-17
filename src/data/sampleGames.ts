import type { Color } from '../types';

export interface SampleGameSeed {
  id: string;
  white: string;
  black: string;
  userColor: Color;
  result: string;
  pgn: string;
  description: string;
}

export const SAMPLE_GAMES: SampleGameSeed[] = [
  {
    id: 'sample-game-1',
    white: 'You (ELO GO UPP)',
    black: 'Aggressive_950',
    userColor: 'w',
    result: '0-1',
    description: 'Painful tactical collapse: missed opponent gift on move 7, then blundered into a back-rank / fork.',
    pgn: `[Event "Rated Rapid"]
[White "You (ELO GO UPP)"]
[Black "Aggressive_950"]
[Result "0-1"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. d3 Nf6 5. Nc3 d6 6. Bg5 h6 7. Bh4 g5 8. Bg3 Bg4 9. h3 Bh5 10. O-O Nd4 11. Nxd4 Bxd1 12. Raxd1 Bxd4 13. Nd5 Nxd5 14. Bxd5 c6 15. Bb3 Bxb2 16. Rb1 Bd4 17. Kh1 h5 18. f3 h4 19. Bf2 Bxf2 20. Rxf2 Qa5 0-1`,
  },
  {
    id: 'sample-game-2',
    white: 'Sloppy_1100',
    black: 'You (ELO GO UPP)',
    userColor: 'b',
    result: '0-1',
    description: 'Opponent played badly and hung material early—perfect Steelman Duel & Missed Punishment material.',
    pgn: `[Event "Rated Rapid"]
[White "Sloppy_1100"]
[Black "You (ELO GO UPP)"]
[Result "0-1"]

1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. e3 O-O 6. Nf3 Nbd7 7. Rc1 c6 8. Bd3 dxc4 9. Bxc4 Nd5 10. Bxe7 Qxe7 11. O-O Nxc3 12. Rxc3 e5 13. Qc2 e4 14. Nd2 Nf6 15. Bb3 Bf5 16. Rc5 Bg6 17. Re5 Qd6 18. Nc4 Qc7 19. Nd2 Ng4 20. Rg5 Qxh2# 0-1`,
  },
  {
    id: 'sample-game-3',
    white: 'You (ELO GO UPP)',
    black: 'Tactical_1350',
    userColor: 'w',
    result: '0-1',
    description: 'You built a huge attacking setup, dropped the initiative on move 13, and got counter-punished.',
    pgn: `[Event "Rated Rapid"]
[White "You (ELO GO UPP)"]
[Black "Tactical_1350"]
[Result "0-1"]

1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6 6. Be3 e5 7. Nb3 Be6 8. f3 Be7 9. Qd2 O-O 10. O-O-O Nbd7 11. g4 b5 12. g5 Nh5 13. Kb1 Nb6 14. h4 Nc4 15. Bxc4 bxc4 16. Nc1 Rb8 17. Nd5 Bxd5 18. Qxd5 Qc7 19. Ne2 Rb5 20. Qd2 Rfb8 21. b3 cxb3 22. cxb3 a5 0-1`,
  },
];
