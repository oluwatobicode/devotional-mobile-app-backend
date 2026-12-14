export type AppStatusResponse = {
  minVersion: string;
  maintenance: boolean;
  message: string | null;
  storeUrl?: string;
  statusUrl?: string;
};

export const PLATFORM = {
  IOS: 'ios',
  ANDROID: 'android',
} as const;

export type Platform = (typeof PLATFORM)[keyof typeof PLATFORM];
