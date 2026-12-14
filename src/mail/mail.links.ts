import { env } from '../config/env.validation';

/** Screens an email link can open. */
export type EmailLinkPath = 'verify-email' | 'reset-password';

export interface LinkConfig {
  /** APP_DEEP_LINK, e.g. `lambapp://`. */
  deepLink: string;
  /** APP_WEB_URL, e.g. `https://lamba.app`. Optional. */
  webUrl?: string;
}

export interface EmailLink {
  /** Opens the app directly: `lambapp://verify-email?token=…`. */
  app: string;
  /**
   * The https page that opens the app (or the store). Only when APP_WEB_URL
   * is set. Preferred as the button: some mail clients (Gmail) drop links
   * that aren't http(s).
   */
  web?: string;
}

export function linkConfigFromEnv(): LinkConfig {
  return { deepLink: env.APP_DEEP_LINK, webUrl: env.APP_WEB_URL };
}

/** The one place email links are built. */
export function buildEmailLink(
  path: EmailLinkPath,
  token: string,
  config: LinkConfig = linkConfigFromEnv(),
): EmailLink {
  const query = `?token=${encodeURIComponent(token)}`;
  const app = `${config.deepLink}${path}${query}`;
  if (!config.webUrl) return { app };
  const base = config.webUrl.replace(/\/+$/, '');
  return { app, web: `${base}/${path}${query}` };
}
