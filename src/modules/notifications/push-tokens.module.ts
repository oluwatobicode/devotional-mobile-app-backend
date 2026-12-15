import { Module } from '@nestjs/common';
import { PushTokenController } from './push-token.controller';
import { PushTokenService } from './push-token.service';

/**
 * Expo push tokens (block 4.2): POST / DELETE /me/push-token. Exported for
 * sign-out (AuthController) and, later, the push worker (block 4.3). Needs
 * only Prisma and Redis (both global), so AuthModule can import it without
 * a cycle.
 */
@Module({
  controllers: [PushTokenController],
  providers: [PushTokenService],
  exports: [PushTokenService],
})
export class PushTokensModule {}
