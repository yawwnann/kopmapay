import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  UseGuards,
  Param,
} from '@nestjs/common';
import { SavingsService } from './savings.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { SyncSavingsDto } from './dto/sync-savings.dto';

interface AuthenticatedRequest {
  user: {
    sub: string;
    role: string;
    email?: string;
    name?: string;
  };
}

@Controller('savings')
@UseGuards(JwtAuthGuard)
export class SavingsController {
  constructor(private savingsService: SavingsService) {}

  @Get('me')
  getMySavings(@Req() req) {
    return this.savingsService.getMySavings(req.user.sub);
  }

  @Get('me/breakdown')
  getSavingsBreakdown(@Req() req) {
    return this.savingsService.getSavingsBreakdown(req.user.sub);
  }

  @Get('me/chart')
  getSavingsChart(@Req() req) {
    return this.savingsService.getSavingsChart(req.user.sub);
  }

  @Get()
  getAllSavings() {
    return this.savingsService.getAllSavings();
  }

  /**
   * Preview the difference between stored totals and totals recomputed from
   * transactions. Declared before the parametric routes on purpose.
   */
  @Get('sync/preview')
  @Roles('ADMIN')
  previewSavingsSync() {
    return this.savingsService.previewSavingsSync();
  }

  /** Recompute stored totals from transactions (only differing rows). */
  @Post('sync')
  @Roles('ADMIN')
  applySavingsSync(
    @Body() syncSavingsDto: SyncSavingsDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.savingsService.applySavingsSync(
      req.user.sub,
      req.user.name,
      syncSavingsDto?.notifyMembers ?? true,
    );
  }

  @Get(':id/breakdown')
  getSavingsBreakdownByUserId(@Param('id') id: string) {
    return this.savingsService.getSavingsBreakdown(id);
  }

  @Get('history/:userId')
  getSavingsHistory(@Param('userId') userId: string) {
    return this.savingsService.getSavingsHistory(userId);
  }
}
