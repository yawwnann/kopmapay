import {
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Body,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AdminTransactionsService } from './admin-transactions.service';
import {
  AdminAdjustSavingsDto,
  AdminCreateIncomeDto,
  AdminCreateWithdrawalDto,
} from './dto/admin-transaction.dto';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { StorageService } from '../storage/storage.service';

interface JwtRequest extends Request {
  user: {
    sub: string;
    role: string;
    email: string;
    name: string;
  };
}

@Controller('admin/transactions')
@UseGuards(JwtAuthGuard)
@Roles('ADMIN')
export class AdminTransactionsController {
  constructor(
    private adminTransactionsService: AdminTransactionsService,
    private storageService: StorageService,
  ) {}

  /**
   * Admin adds income directly to member's savings
   * Creates an APPROVED payment directly WITH proof image (optional)
   */
  @Post('income')
  @UseInterceptors(FileInterceptor('proofImage'))
  async addIncome(
    @Body() adminCreateIncomeDto: AdminCreateIncomeDto,
    @Req() req: JwtRequest,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    let proofImageUrl: string | undefined;

    if (file) {
      proofImageUrl = await this.storageService.saveFile(file, 'proofs');
    }

    return this.adminTransactionsService.addIncome(
      req.user.sub,
      adminCreateIncomeDto,
      proofImageUrl,
    );
  }

  /**
   * Admin adds withdrawal directly for member
   * Creates an APPROVED withdrawal directly WITH proof image (optional)
   */
  @Post('withdrawal')
  @UseInterceptors(FileInterceptor('proofImage'))
  async addWithdrawal(
    @Body() adminCreateWithdrawalDto: AdminCreateWithdrawalDto,
    @Req() req: JwtRequest,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    let proofImageUrl: string | undefined;

    if (file) {
      proofImageUrl = await this.storageService.saveFile(file, 'proofs');
    }

    return this.adminTransactionsService.addWithdrawal(
      req.user.sub,
      adminCreateWithdrawalDto,
      proofImageUrl,
    );
  }

  /**
   * Admin sets a member's per-type savings balances and emails the member.
   * Corrections are recorded as approved "Koreksi ..." transactions.
   */
  @Post('adjust-savings')
  @HttpCode(HttpStatus.OK)
  async adjustSavings(
    @Body() dto: AdminAdjustSavingsDto,
    @Req() req: JwtRequest,
  ) {
    return this.adminTransactionsService.adjustSavings(req.user.sub, dto);
  }
}
