import { greeting, layout, p, type RenderedEmail } from './layout';

export interface WelcomeData {
  name: string;
}

export function welcomeEmail(data: WelcomeData): RenderedEmail {
  return layout('Welcome to Lamba', [
    p(greeting(data.name)),
    p('Welcome to Lamba. We’re so glad you’re here.'),
    p(
      'Lamba is a quiet place to pray, read your Bible and keep a daily rhythm with God, with friends cheering you on. Lamb will be there each day to help you keep going.',
    ),
    p('Open the app whenever you’re ready to start.'),
  ]);
}
