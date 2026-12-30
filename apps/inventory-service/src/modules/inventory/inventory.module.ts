import { Module } from '@nestjs/common';
import { CallerTokenGuard } from '@jcool/platform/internal-api';
import { InventoryParticipantService } from './application/inventory-participant.service';
import { STOCK_ADMIN } from './application/ports/stock-admin.port';
import { STOCK_GATE } from './application/ports/stock-gate.port';
import { STOCK_READER } from './application/ports/stock-reader.port';
import { STOCK_REPOSITORY } from './application/ports/stock-repository.port';
import { INVENTORY_PARTICIPANT } from './application/public/inventory-participant.port';
import { ReleaseLapsedHoldsUseCase } from './application/release-lapsed-holds.use-case';
import { StockAdminService } from './application/stock-admin.service';
import { StockAvailabilityService } from './application/stock-availability.service';
import { StockGateRefusalAudit } from './application/stock-gate-refusal-audit';
import { StockGateService } from './application/stock-gate.service';
import { IdentityModule } from './identity.module';
import { RedisStockGate } from './infrastructure/redis-stock-gate';
import { StockAdminRepository } from './infrastructure/stock-admin.repository';
import { StockReaderRepository } from './infrastructure/stock-reader.repository';
import { StockRepository } from './infrastructure/stock.repository';
import { AdminInventoryController } from './interface/admin-inventory.controller';
import { AvailabilityController } from './interface/internal/availability.controller';
import { ReservationsController } from './interface/internal/reservations.controller';
import { StockGateController } from './interface/internal/stock-gate.controller';
import { LapsedHoldSweepScheduler } from './interface/lapsed-hold-sweep.scheduler';
import { StockGateReconcileScheduler } from './interface/stock-gate-reconcile.scheduler';

@Module({
  imports: [IdentityModule],
  controllers: [ReservationsController, AvailabilityController, StockGateController, AdminInventoryController],
  providers: [
    StockAdminService,
    StockAvailabilityService,
    StockGateService,
    StockGateRefusalAudit,
    { provide: STOCK_GATE, useClass: RedisStockGate },
    StockGateReconcileScheduler,
    { provide: STOCK_READER, useClass: StockReaderRepository },
    { provide: STOCK_REPOSITORY, useClass: StockRepository },
    { provide: STOCK_ADMIN, useClass: StockAdminRepository },
    InventoryParticipantService,
    { provide: INVENTORY_PARTICIPANT, useExisting: InventoryParticipantService },
    ReleaseLapsedHoldsUseCase,
    LapsedHoldSweepScheduler,
    // A provider, not just a route guard, so a service with no caller token fails at boot.
    CallerTokenGuard,
  ],
})
export class InventoryModule {}
