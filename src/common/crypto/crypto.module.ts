import { Global, Module } from '@nestjs/common';
import { CryptoService } from './crypto.service';

/** Per-user encryption, available everywhere (docs/backend.md section 7). */
@Global()
@Module({
  providers: [CryptoService],
  exports: [CryptoService],
})
export class CryptoModule {}
