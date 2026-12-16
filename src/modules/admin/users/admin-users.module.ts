import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { BoardModule } from '../../circles/board/board.module';
import { UsersModule } from '../../users/users.module';
import { AdminModule } from '../admin.module';
import { AdminCirclesController } from '../circles/admin-circles.controller';
import { AdminCirclesService } from '../circles/admin-circles.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';

// staff panel: users and circles
@Module({
  imports: [AdminModule, AuthModule, UsersModule, BoardModule],
  controllers: [AdminUsersController, AdminCirclesController],
  providers: [AdminUsersService, AdminCirclesService],
  exports: [AdminUsersService, AdminCirclesService],
})
export class AdminUsersModule {}
