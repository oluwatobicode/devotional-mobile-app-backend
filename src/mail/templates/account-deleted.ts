import { greeting, layout, p, type RenderedEmail } from './layout';

export interface AccountDeletedData {
  name: string;
}

export function accountDeletedEmail(data: AccountDeletedData): RenderedEmail {
  return layout('Your Lamba account has been deleted', [
    p(greeting(data.name)),
    p(
      'Your Lamba account and everything saved with it have been permanently deleted, as you asked.',
    ),
    p(
      'Thank you for praying with us. If you ever want to come back, you’re always welcome to start again.',
    ),
  ]);
}
