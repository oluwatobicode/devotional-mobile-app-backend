// board "now" clock; a provider so tests can pin it
export const BOARD_CLOCK = Symbol('BOARD_CLOCK');
export type BoardClock = () => Date;
export const systemBoardClock: BoardClock = () => new Date();
