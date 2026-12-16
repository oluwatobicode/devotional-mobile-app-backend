import type { Request } from 'express';
import type { StaffRole } from '../../generated/prisma/enums';

// Who is calling: set by SessionGuard on every signed-in request.
export interface AuthContext {
  userId: string;
  sessionId: string;
}

// staff on an admin route; role read from the db on this request
export interface StaffContext extends AuthContext {
  role: StaffRole;
}

// Per-request audit state for AuditInterceptor (block 5.2).
export interface AuditState {
  // A safe summary a handler adds to the row (ids, counts, field names; never private text).
  summary?: Record<string, unknown>;
  // Set once the handler wrote the row itself (inside its transaction).
  written?: boolean;
}

// An Express request after SessionGuard ran. `auth` is unset on @Public() routes.
export interface AppRequest extends Request {
  auth?: AuthContext;
  // Staff panel routes only (AdminGuard).
  staff?: StaffContext;
  // Staff panel routes only (AuditInterceptor).
  audit?: AuditState;
}
