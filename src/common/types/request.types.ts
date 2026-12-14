import type { Request } from 'express';

/** Who is calling: set by SessionGuard on every signed-in request. */
export interface AuthContext {
  userId: string;
  sessionId: string;
}

/** An Express request after SessionGuard ran. `auth` is unset on @Public() routes. */
export interface AppRequest extends Request {
  auth?: AuthContext;
}
