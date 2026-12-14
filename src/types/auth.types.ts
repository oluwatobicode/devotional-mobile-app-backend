/**
 * The signed-in user as the app stores it (`lamb-app/src/stores/auth.ts`).
 * `campus` is left out when the user hasn't set one.
 */
export interface AppUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  /** ISO time the account was made, for "joined Nov 2026". */
  joinedAt: string;
  campus?: string;
}

/** What sign-up, sign-in and refresh return. */
export interface AuthResult {
  user: AppUser;
  accessToken: string;
  refreshToken: string;
  /** Seconds until `accessToken` expires. */
  expiresIn: number;
}

/** Ways a user can sign in, for Settings (e.g. hide "Change password" without one). */
export type SignInMethod = 'password' | 'google' | 'apple';

/** GET /v1/me. `signInMethods` sits beside `user` so the app's User type is unchanged. */
export interface MeResult {
  user: AppUser;
  signInMethods: SignInMethod[];
}
