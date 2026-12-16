import type { EmailLink } from '../mail.links';
import { button, link, type Block } from './layout';

// button plus copyable link; https button when there's a web fallback
export function linkBlocks(label: string, links: EmailLink): Block[] {
  if (links.web) {
    return [
      button(label, links.web),
      link('Button not working? Paste this into your browser:', links.web),
      link('Or open it straight in the app:', links.app),
    ];
  }
  return [
    button(label, links.app),
    link('Button not working? Open this link on your phone:', links.app),
  ];
}
