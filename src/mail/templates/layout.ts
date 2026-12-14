/** What every template returns. */
export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes a value for HTML text and attribute values. Use on every interpolation. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** One line, no control characters: safe for a subject line or plain text. */
export function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

/** "Hi Ada," or "Hi there," when there's no name. */
export function greeting(name: string | undefined): string {
  const clean = oneLine(name ?? '');
  return clean ? `Hi ${clean},` : 'Hi there,';
}

/**
 * Masks an address so it can be recognised but not read in full:
 * `treasure@gmail.com` → `tr•••@gmail.com`.
 */
export function maskEmail(email: string): string {
  const clean = oneLine(email);
  const at = clean.lastIndexOf('@');
  if (at < 1) return '•••';
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const shown = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${shown}•••@${domain}`;
}

/** A block of the email body. Strings are plain text and get escaped. */
export type Block =
  | { kind: 'p'; text: string }
  | { kind: 'button'; label: string; href: string }
  | { kind: 'link'; label: string; href: string }
  | { kind: 'small'; text: string };

export const p = (text: string): Block => ({ kind: 'p', text });
export const small = (text: string): Block => ({ kind: 'small', text });
export const button = (label: string, href: string): Block => ({
  kind: 'button',
  label,
  href,
});
export const link = (label: string, href: string): Block => ({
  kind: 'link',
  label,
  href,
});

const SIGN_OFF = 'With love,\nLamb and the Lamba team';
const FOOTER =
  'You’re getting this email because of your Lamba account. Just reply if you need help.';

const COLORS = {
  page: '#f6f4ef',
  card: '#ffffff',
  text: '#2b2b2b',
  muted: '#6b6b6b',
  accent: '#3d6b4f',
};

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

/**
 * Builds the HTML and plain-text versions from the same blocks. Simple
 * table layout with inline styles only (no external CSS or images), which
 * renders in Gmail, Outlook and Apple Mail.
 */
export function layout(subject: string, blocks: Block[]): RenderedEmail {
  const cleanSubject = oneLine(subject);
  return {
    subject: cleanSubject,
    html: renderHtml(cleanSubject, blocks),
    text: renderText(blocks),
  };
}

function renderHtml(subject: string, blocks: Block[]): string {
  const body = blocks.map(blockHtml).join('\n');
  const signOff = escapeHtml(SIGN_OFF).replace('\n', '<br>');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLORS.page};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLORS.page};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:${COLORS.card};border-radius:12px;">
<tr><td style="padding:28px 28px 8px 28px;font-family:${FONT};font-size:20px;font-weight:bold;color:${COLORS.accent};">Lamba</td></tr>
<tr><td style="padding:8px 28px 24px 28px;font-family:${FONT};font-size:16px;line-height:24px;color:${COLORS.text};">
${body}
<p style="margin:24px 0 0 0;">${signOff}</p>
</td></tr>
</table>
<p style="max-width:560px;margin:16px auto 0 auto;font-family:${FONT};font-size:12px;line-height:18px;color:${COLORS.muted};">${escapeHtml(FOOTER)}</p>
</td></tr>
</table>
</body>
</html>`;
}

function blockHtml(block: Block): string {
  switch (block.kind) {
    case 'p':
      return `<p style="margin:0 0 16px 0;">${escapeHtml(block.text)}</p>`;
    case 'small':
      return `<p style="margin:0 0 16px 0;font-size:14px;line-height:20px;color:${COLORS.muted};">${escapeHtml(block.text)}</p>`;
    case 'button':
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px 0;"><tr><td style="border-radius:8px;background-color:${COLORS.accent};"><a href="${escapeHtml(block.href)}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(block.label)}</a></td></tr></table>`;
    case 'link':
      return `<p style="margin:0 0 16px 0;font-size:14px;line-height:20px;color:${COLORS.muted};">${escapeHtml(block.label)} <a href="${escapeHtml(block.href)}" style="color:${COLORS.accent};word-break:break-all;">${escapeHtml(block.href)}</a></p>`;
  }
}

function renderText(blocks: Block[]): string {
  const lines = blocks.map((block) => {
    switch (block.kind) {
      case 'p':
      case 'small':
        return block.text;
      case 'button':
        return `${block.label}: ${block.href}`;
      case 'link':
        return `${block.label} ${block.href}`;
    }
  });
  return `${[...lines, SIGN_OFF, '--', FOOTER].join('\n\n')}\n`;
}
