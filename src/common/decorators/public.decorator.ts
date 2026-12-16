import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

// route reachable without signing in
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
