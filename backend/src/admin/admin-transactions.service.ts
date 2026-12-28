import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Prisma, SavingType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  AdminAdjustSavingsDto,
  AdminCreateIncomeDto,
  AdminCreateWithdrawalDto,
} from './dto/admin-transaction.dto';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService, SavingsBalanceSnapshot } from '../email/email.service';
import { normalizePaymentMethod } from '../common/utils/payment-method.util';
import {
  formatSignedRupiah,
  roundToCents,
} from '../common/utils/currency.util';
import {
  calculateSavingsBreakdown,
  calculateSavingsTotal,
} from '../savings/savings-breakdown.util';

@Injectable()
export class AdminTransactionsService {
  private readonly logger = new Logger(AdminTransactionsService.name);

  constructor(
    private prisma: PrismaService,
    private notificationsGateway: NotificationsGateway,
    private notificationsService: NotificationsService,
    private emailService: EmailService,
  ) {}

  /**
   * Admin adds income directly to member's savings
   * Creates an APPROVED payment directly (no verification needed)
   * Requires proof image (uploaded by admin)
   */
  async addIncome(
    adminId: string,
    dto: AdminCreateIncomeDto,
    proofImageUrl?: string,
  ) {
    // Validate user exists
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.isActive) {
      throw new BadRequestException('User account is not active');
    }

    // Use custom date or current date
    const transactionDate = dto.transactionDate
      ? new Date(dto.transactionDate)
      : new Date();

    // Create payment with APPROVED status directly
    const payment = await this.prisma.$transaction(async (tx) => {
      // Create payment record as APPROVED
      const newPayment = await tx.payment.create({
        data: {
          userId: dto.userId,
          nominal: new Prisma.Decimal(dto.nominal),
          proofImage: proofImageUrl || '/uploads/proofs/admin-direct-deposit.png',
          description: dto.description || 'Admin deposit',
          paymentMethod: normalizePaymentMethod(dto.paymentMethod) as any,
          status: 'APPROVED',
          verifiedBy: adminId,
          verifiedAt: transactionDate,
          createdAt: transactionDate,
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      }) as any;

      // Update user's savings
      await tx.saving.upsert({
        where: { userId: dto.userId },
        update: {
          total: {
            increment: dto.nominal,
          },
        },
        create: {
          userId: dto.userId,
          total: new Prisma.Decimal(dto.nominal),
        },
      });

      // Track in MandatorySaving or VoluntarySaving based on description
      const desc = (dto.description || '').toLowerCase();
      const month = transactionDate.getMonth() + 1;
      const year = transactionDate.getFullYear();

      if (desc.includes('wajib')) {
        await tx.mandatorySaving.upsert({
          where: {
            userId_month_year: {
              userId: dto.userId,
              month,
              year,
            },
          },
          update: {
            nominal: new Prisma.Decimal(dto.nominal),
            status: 'PAID',
            paidAt: transactionDate,
            paymentId: newPayment.id,
          },
          create: {
            userId: dto.userId,
            month,
            year,
            nominal: new Prisma.Decimal(dto.nominal),
            status: 'PAID',
            paidAt: transactionDate,
            paymentId: newPayment.id,
          },
        });
      } else if (desc.includes('pokok')) {
        // Pokok saving - track as voluntary saving for breakdown tracking
        await tx.voluntarySaving.create({
          data: {
            userId: dto.userId,
            nominal: new Prisma.Decimal(dto.nominal),
            paymentId: newPayment.id,
            createdAt: transactionDate,
          },
        });
      } else {
        // Voluntary saving (not pokok and not wajib)
        await tx.voluntarySaving.create({
          data: {
            userId: dto.userId,
            nominal: new Prisma.Decimal(dto.nominal),
            paymentId: newPayment.id,
            createdAt: transactionDate,
          },
        });
      }

      return newPayment;
    });

    // Notify user via WebSocket
    this.notificationsGateway.broadcastPaymentUpdate(payment.userId, {
      id: payment.id,
      userName: payment.user.name,
      amount: Number(payment.nominal),
      status: payment.status,
    });

    // Create notification for user
    await this.notificationsService.create({
      type: 'payment',
      title: 'Saldo Ditambahkan',
      message: `Admin telah menambahkan saldo sebesar Rp${Number(payment.nominal).toLocaleString('id-ID')} ke akun Anda${dto.description ? ` (${dto.description})` : ''}`,
      actionUrl: '/pembayaran/riwayat',
      userId: payment.userId,
    });

    // Send email notification
    await this.emailService.sendPaymentNotification(
      payment.user.email,
      payment.user.name,
      Number(payment.nominal),
      'APPROVED',
    );

    return {
      success: true,
      message: 'Income added successfully',
      payment,
    };
  }

  /**
   * Admin adds withdrawal directly for member
   * Creates an APPROVED withdrawal directly (no verification needed)
   * Requires proof image (uploaded by admin)
   */
  async addWithdrawal(
    adminId: string,
    dto: AdminCreateWithdrawalDto,
    proofImageUrl?: string,
  ) {
    // Validate user exists
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.isActive) {
      throw new BadRequestException('User account is not active');
    }

    // Check savings balance
    const saving = await this.prisma.saving.findUnique({
      where: { userId: dto.userId },
    });

    if (!saving || saving.total.lessThan(new Prisma.Decimal(dto.nominal))) {
      throw new BadRequestException(
        `Insufficient balance. Available: Rp${saving ? Number(saving.total).toLocaleString('id-ID') : '0'}`,
      );
    }

    // Get savings breakdown to validate specific saving type balance
    const approvedPayments = await this.prisma.payment.findMany({
      where: { userId: dto.userId, status: 'APPROVED' },
      select: { nominal: true, description: true },
    });

    const approvedWithdrawals = await this.prisma.withdrawal.findMany({
      where: { userId: dto.userId, status: 'APPROVED' },
      select: { nominal: true, savingType: true },
    });

    // Calculate breakdown by type
    const breakdown = {
      Pokok: 0,
      Wajib: 0,
      Sukarela: 0,
    };

    approvedPayments.forEach((payment) => {
      const desc = (payment.description || '').toLowerCase();
      const amount = Number(payment.nominal);

      if (desc.includes('pokok')) {
        breakdown.Pokok += amount;
      } else if (desc.includes('wajib')) {
        breakdown.Wajib += amount;
      } else {
        breakdown.Sukarela += amount;
      }
    });

    // Subtract approved withdrawals by type
    approvedWithdrawals.forEach((withdrawal) => {
      const amount = Number(withdrawal.nominal);
      const type = withdrawal.savingType;

      if (type === 'Semua') {
        const currentTotal =
          breakdown.Pokok + breakdown.Wajib + breakdown.Sukarela;
        if (currentTotal > 0) {
          breakdown.Pokok -= Math.round(
            (amount * breakdown.Pokok) / currentTotal,
          );
          breakdown.Wajib -= Math.round(
            (amount * breakdown.Wajib) / currentTotal,
          );
          breakdown.Sukarela -= Math.round(
            (amount * breakdown.Sukarela) / currentTotal,
          );
        }
      } else if (breakdown[type] !== undefined) {
        breakdown[type] -= amount;
      }
    });

    // Validate if user has enough balance for the specific saving type
    const availableBalance = breakdown[dto.savingType];

    if (availableBalance < dto.nominal) {
      throw new BadRequestException(
        `Insufficient balance for ${dto.savingType}. Available: Rp${availableBalance.toLocaleString('id-ID')}`,
      );
    }

    // Use custom date or current date
    const transactionDate = dto.transactionDate
      ? new Date(dto.transactionDate)
      : new Date();

    // Create withdrawal with APPROVED status directly
    const withdrawal = await this.prisma.$transaction(async (tx) => {
      // Create withdrawal record as APPROVED
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const newWithdrawal = await tx.withdrawal.create({
        data: {
          userId: dto.userId,
          nominal: new Prisma.Decimal(dto.nominal),
          proofImage: proofImageUrl,
          reason: `[Admin] ${dto.reason}`,
          savingType: dto.savingType as any,
          paymentMethod: (dto.paymentMethod || 'Cash') as any,
          status: 'APPROVED',
          verifiedBy: adminId,
          verifiedAt: transactionDate,
          createdAt: transactionDate,
        } as any,
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      });

      // Decrease user's savings
      await tx.saving.update({
        where: { userId: dto.userId },
        data: {
          total: {
            decrement: dto.nominal,
          },
        },
      });

      return newWithdrawal;
    });

    // Notify user via WebSocket
    this.notificationsGateway.broadcastWithdrawalUpdate(withdrawal.userId, {
      id: withdrawal.id,
      userName: withdrawal.user.name,
      amount: Number(withdrawal.nominal),
      status: withdrawal.status,
    });

    // Create notification for user
    await this.notificationsService.create({
      type: 'withdrawal',
      title: 'Saldo Ditarik',
      message: `Admin telah menarik saldo sebesar Rp${Number(withdrawal.nominal).toLocaleString('id-ID')} dari akun Anda (${dto.reason})`,
      actionUrl: '/penarikan/riwayat',
      userId: withdrawal.userId,
    });

    // Send email notification
    await this.emailService.sendWithdrawalNotification(
      withdrawal.user.email,
      withdrawal.user.name,
      Number(withdrawal.nominal),
      'APPROVED',
    );

    return {
      success: true,
      message: 'Withdrawal added successfully',
      withdrawal,
    };
  }

  /**
   * Admin sets a member's per-type savings balances (pokok / wajib / sukarela).
   *
   * Per-type balances are derived from APPROVED transactions, so corrections are
   * recorded as APPROVED "Koreksi ..." payment / withdrawal rows rather than
   * overwriting history. The stored Saving.total is then recomputed from all
   * approved transactions, healing any prior drift. A single email notification
   * (before -> after -> reason) is sent to the member after the DB commit.
   */
  async adjustSavings(adminId: string, dto: AdminAdjustSavingsDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      select: { id: true, name: true, email: true, isActive: true, role: true },
    });

    if (!user || user.role !== 'ANGGOTA') {
      throw new NotFoundException('Anggota tidak ditemukan');
    }

    if (!user.isActive) {
      throw new BadRequestException('Akun anggota tidak aktif');
    }

    const target = {
      pokok: roundToCents(dto.pokok),
      wajib: roundToCents(dto.wajib),
      sukarela: roundToCents(dto.sukarela),
    };
    const types = [
      { key: 'pokok' as const, label: 'Pokok' },
      { key: 'wajib' as const, label: 'Wajib' },
      { key: 'sukarela' as const, label: 'Sukarela' },
    ];
    const reason = dto.reason.trim();
    const adjustedAt = new Date();
    const tolerance = 0.005;
    // Proof image is required on Payment; use the same placeholder as other admin rows.
    const correctionProofImage = '/uploads/proofs/admin-direct-deposit.png';

    const result = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const loadState = async () => {
          const [saving, payments, withdrawals] = await Promise.all([
            tx.saving.findUnique({ where: { userId: user.id } }),
            tx.payment.findMany({
              where: { userId: user.id, status: 'APPROVED' },
              select: { nominal: true, description: true },
            }),
            tx.withdrawal.findMany({
              where: { userId: user.id, status: 'APPROVED' },
              select: { nominal: true, savingType: true },
            }),
          ]);
          return {
            saving,
            payments: [...payments],
            withdrawals: [...withdrawals],
            breakdown: calculateSavingsBreakdown(payments, withdrawals),
            total: saving
              ? Number(saving.total)
              : Number(calculateSavingsTotal(payments, withdrawals)),
          };
        };

        const initial = await loadState();
        const before: SavingsBalanceSnapshot = {
          pokok: roundToCents(initial.breakdown.pokok),
          wajib: roundToCents(initial.breakdown.wajib),
          sukarela: roundToCents(initial.breakdown.sukarela),
          total: roundToCents(initial.total),
        };

        // Optimistic concurrency: reject stale target values from the admin form.
        const expected = {
          pokok: roundToCents(dto.expectedPokok),
          wajib: roundToCents(dto.expectedWajib),
          sukarela: roundToCents(dto.expectedSukarela),
        };
        if (
          types.some(
            ({ key }) => Math.abs(before[key] - expected[key]) > tolerance,
          )
        ) {
          throw new ConflictException(
            'Saldo anggota telah berubah sejak terakhir dimuat. Muat ulang data sebelum melakukan koreksi.',
          );
        }

        const state = {
          payments: initial.payments,
          withdrawals: initial.withdrawals,
        };
        const correctionIds: string[] = [];

        // Historical "Semua" withdrawals are split proportionally against the
        // running breakdown, so new payment rows can slightly shift older splits.
        // Iterate until the derived breakdown matches the requested targets.
        for (let pass = 0; pass < 5; pass++) {
          const current = calculateSavingsBreakdown(
            state.payments,
            state.withdrawals,
          );
          const deltas = types
            .map((type) => ({
              ...type,
              delta: roundToCents(
                target[type.key] - roundToCents(current[type.key]),
              ),
            }))
            .filter(({ delta }) => Math.abs(delta) >= tolerance);

          if (deltas.length === 0) {
            break;
          }

          for (const { label, delta } of deltas) {
            if (delta > 0) {
              const description = `Koreksi Simpanan ${label}`;
              const payment = await tx.payment.create({
                data: {
                  userId: user.id,
                  nominal: new Prisma.Decimal(delta),
                  proofImage: correctionProofImage,
                  description,
                  paymentMethod: 'Cash',
                  status: 'APPROVED',
                  verifiedBy: adminId,
                  verifiedAt: adjustedAt,
                  createdAt: adjustedAt,
                },
                select: { id: true, nominal: true, description: true },
              });
              state.payments.push(payment);
              correctionIds.push(payment.id);
            } else {
              const withdrawal = await tx.withdrawal.create({
                data: {
                  userId: user.id,
                  nominal: new Prisma.Decimal(-delta),
                  reason: `Koreksi Simpanan ${label}: ${reason}`,
                  savingType: label as SavingType,
                  paymentMethod: 'Cash',
                  status: 'APPROVED',
                  verifiedBy: adminId,
                  verifiedAt: adjustedAt,
                  createdAt: adjustedAt,
                },
                select: { id: true, nominal: true, savingType: true },
              });
              state.withdrawals.push(withdrawal);
              correctionIds.push(withdrawal.id);
            }
          }
        }

        const finalBreakdown = calculateSavingsBreakdown(
          state.payments,
          state.withdrawals,
        );
        if (
          types.some(
            ({ key }) =>
              Math.abs(roundToCents(finalBreakdown[key]) - target[key]) >
              tolerance,
          )
        ) {
          throw new ConflictException(
            'Koreksi tidak dapat diselaraskan dengan riwayat transaksi. Silakan coba lagi.',
          );
        }

        const finalTotal = calculateSavingsTotal(
          state.payments,
          state.withdrawals,
        );
        await tx.saving.upsert({
          where: { userId: user.id },
          update: { total: finalTotal },
          create: { userId: user.id, total: finalTotal },
        });

        const after: SavingsBalanceSnapshot = {
          pokok: roundToCents(finalBreakdown.pokok),
          wajib: roundToCents(finalBreakdown.wajib),
          sukarela: roundToCents(finalBreakdown.sukarela),
          total: roundToCents(Number(finalTotal)),
        };

        return { before, after, correctionIds };
      },
      { timeout: 10000 },
    );

    const changed =
      types.some(
        ({ key }) => Math.abs(result.after[key] - result.before[key]) >= tolerance,
      ) || Math.abs(result.after.total - result.before.total) >= tolerance;

    if (!changed) {
      return {
        success: true,
        message: 'Tidak ada perubahan saldo',
        emailSent: false,
        ...result,
      };
    }

    const totalDelta = roundToCents(result.after.total - result.before.total);
    const message = `Admin telah mengoreksi saldo simpanan Anda (selisih total: ${formatSignedRupiah(totalDelta)}). Alasan: ${reason}`;
    const notification = await this.notificationsService.create({
      type: 'system',
      title: 'Koreksi Saldo Simpanan',
      message,
      actionUrl: '/saldo',
      userId: user.id,
    });
    this.notificationsGateway.broadcastCustomNotification({
      targetUserId: user.id,
      notification: {
        id: notification.id,
        title: 'Koreksi Saldo Simpanan',
        message,
        actionUrl: '/saldo',
      },
    });

    const emailSent = await this.emailService.sendSavingsAdjustmentNotification(
      user.email,
      user.name,
      result.before,
      result.after,
      reason,
      adjustedAt,
    );

    return {
      success: true,
      message: emailSent
        ? 'Koreksi saldo berhasil dan notifikasi email telah dikirim'
        : 'Koreksi saldo berhasil (notifikasi email gagal dikirim)',
      emailSent,
      ...result,
    };
  }
}
