/**
 * The fixed theme list (docs/backend.md §12.2), used to tag verses, prayer
 * points, sermons and books for the word of the day.
 *
 * The order matters: classifiers and anything else that returns several
 * themes return them in this order. Add new themes at the end.
 *
 * `label` fills the reason line, e.g.
 * "Because you've been praying about {label} this week."
 */
export const THEMES = [
  { id: 'anxiety', label: 'anxiety and worry' },
  { id: 'peace', label: 'peace' },
  { id: 'provision', label: "God's provision" },
  { id: 'work', label: 'your work' },
  { id: 'healing', label: 'healing' },
  { id: 'strength', label: 'strength' },
  { id: 'waiting', label: 'waiting on God' },
  { id: 'guidance', label: 'guidance' },
  { id: 'family', label: 'your family' },
  { id: 'marriage', label: 'marriage' },
  { id: 'children', label: 'children' },
  { id: 'friendship', label: 'friendship' },
  { id: 'forgiveness', label: 'forgiveness' },
  { id: 'purity', label: 'purity' },
  { id: 'faith', label: 'faith' },
  { id: 'courage', label: 'courage' },
  { id: 'grief', label: 'grief and loss' },
  { id: 'comfort', label: 'comfort' },
  { id: 'thanksgiving', label: 'thanksgiving' },
  { id: 'praise', label: 'praise' },
  { id: 'purpose', label: 'your purpose' },
  { id: 'wisdom', label: 'wisdom' },
  { id: 'protection', label: "God's protection" },
  { id: 'restoration', label: 'restoration' },
  { id: 'love', label: "God's love" },
  { id: 'obedience', label: 'obedience' },
  { id: 'hope', label: 'hope' },
  { id: 'joy', label: 'joy' },
] as const;

export type Theme = (typeof THEMES)[number]['id'];

/** Theme ids in list order. */
export const THEME_IDS: readonly Theme[] = THEMES.map((t) => t.id);

export const THEME_LABELS = Object.fromEntries(
  THEMES.map((t) => [t.id, t.label]),
) as Readonly<Record<Theme, string>>;

export function isTheme(value: unknown): value is Theme {
  return (
    typeof value === 'string' &&
    (THEME_IDS as readonly string[]).includes(value)
  );
}
