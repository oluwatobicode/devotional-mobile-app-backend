/**
 * The time boards use for "now" (each member's today). A provider so tests can pin it;
 * everywhere else it is the real clock.
 */
export const BOARD_CLOCK = Symbol('BOARD_CLOCK');
export type BoardClock = () => Date;
export const systemBoardClock: BoardClock = () => new Date();
