import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateNotificationDto } from '../notifications/dto/create-notification.dto';
import { EmailService } from '../email/email.service';
import { formatRupiah } from '../common/utils/currency.util';
import { calculateSavingsBreakdown } from './savings-breakdown.util';

/** Minimum gap between two background sync emails (Resend rate limit). */
export const SYNC_EMAIL_INTERVAL_MS = 600;

/** Member page that shows the savings balances. */
const MEMBER_SAVINGS_URL = '/saldo';
const ADMIN_FINANCE_URL = '/admin/keuangan';
const ADMIN_SUMMARY_NAME_LIMIT = 5;

export interface SavingsSyncChange {
  userId: string;
  name: string;
  email: string;
  nim: string | null;
  angkatan: string | null;
  stored: number;
  computed: number;
  difference: number;
}

export interface SavingsSyncPreview {
  totalStored: number;
  totalComputed: number;
  difference: number;
  changes: SavingsSyncChange[];
}

export interface SavingsSyncResult {
  success: true;
  message: string;
  updated: number;
  totalBefore: number;
  totalAfter: number;
  changes: SavingsSyncChange[];
  emailQueued: number;
}

interface SavingsSyncRow {
  userId: string;
  stored: Prisma.Decimal;
  computed: Prisma.Decimal;
  hasSavingsRow: boolean;
}

interface SavingsSyncComputation {
  totalStored: Prisma.Decimal;
  totalComputed: Prisma.Decimal;
  /** Only users whose stored total differs from the computed total. */
  rows: SavingsSyncRow[];
  changes: SavingsSyncChange[];
}

interface SyncEmailJob {
  email: string;
  name: string;
  totalBefore: number;
  totalAfter: number;
  syncedAt: Date;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

@Injectable()
export class SavingsService {
  private readonly logger = new Logger(SavingsService.name);

  /** Background sync emails are chained so they never run in parallel. */
  private emailQueue: Promise<void> = Promise.resolve();

  constructor(
    private prisma: PrismaService,
    private notificationsService: NotificationsService,
    private emailService: EmailService,
  ) {}

  async getMySavings(userId: string) {
    const saving = await this.prisma.saving.findUnique({
      where: { userId },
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

    if (!saving) {
      throw new NotFoundException('Savings account not found');
    }

    return saving;
  }

  async getSavingsBreakdown(userId: string) {
    const saving = await this.prisma.saving.findUnique({
      where: { userId },
    });

    if (!saving) {
      throw new NotFoundException('Savings account not found');
    }

    // Get all approved payments for this user
    const approvedPayments = await this.prisma.payment.findMany({
      where: { userId, status: 'APPROVED' },
      select: { nominal: true, description: true },
    });

    // Get all approved withdrawals for this user
    const approvedWithdrawals = await this.prisma.withdrawal.findMany({
      where: { userId, status: 'APPROVED' },
      select: { nominal: true, savingType: true },
    });

    // Calculate breakdown by type (payments added, withdrawals subtracted)
    const breakdown = calculateSavingsBreakdown(
      approvedPayments,
      approvedWithdrawals,
    );

    return {
      total: Number(saving.total),
      breakdown,
      details: [
        { type: 'Simpanan Pokok', amount: breakdown.pokok },
        { type: 'Simpanan Wajib', amount: breakdown.wajib },
        { type: 'Simpanan Sukarela', amount: breakdown.sukarela },
      ],
    };
  }

  async getSavingsChart(userId: string) {
    const months: string[] = [];
    const monthNames = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'Mei',
      'Jun',
      'Jul',
      'Agu',
      'Sep',
      'Okt',
      'Nov',
      'Des',
    ];

    // Generate last 6 months labels
    for (let i = 5; i >= 0; i--) {
      const d = new Date();
      d.setMonth(d.getMonth() - i);
      months.push(`${monthNames[d.getMonth()]} ${d.getFullYear()}`);
    }

    // Get all approved payments for calculating monthly accumulation
    const approvedPayments = await this.prisma.payment.findMany({
      where: { userId, status: 'APPROVED' },
      select: { nominal: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    // Get all withdrawals for this user
    const withdrawals = await this.prisma.withdrawal.findMany({
      where: { userId, status: 'APPROVED' },
      select: { nominal: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    // Calculate cumulative savings by month
    const chartData = months.map((label, index) => {
      const targetDate = new Date();
      targetDate.setMonth(targetDate.getMonth() - (5 - index));
      const targetMonth = targetDate.getMonth();
      const targetYear = targetDate.getFullYear();

      // Sum all approved payments up to this month
      let cumulativeSavings = 0;

      approvedPayments.forEach((payment) => {
        const paymentDate = new Date(payment.createdAt);
        if (
          paymentDate.getFullYear() < targetYear ||
          (paymentDate.getFullYear() === targetYear &&
            paymentDate.getMonth() <= targetMonth)
        ) {
          cumulativeSavings += Number(payment.nominal);
        }
      });

      // Subtract approved withdrawals up to this month
      withdrawals.forEach((withdrawal) => {
        const withdrawalDate = new Date(withdrawal.createdAt);
        if (
          withdrawalDate.getFullYear() < targetYear ||
          (withdrawalDate.getFullYear() === targetYear &&
            withdrawalDate.getMonth() <= targetMonth)
        ) {
          cumulativeSavings -= Number(withdrawal.nominal);
        }
      });

      return {
        label,
        balance: Math.max(0, cumulativeSavings),
      };
    });

    return {
      labels: months,
      data: chartData,
    };
  }

  async getAllSavings() {
    return this.prisma.saving.findMany({
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            angkatan: true,
          },
        },
      },
      orderBy: {
        total: 'desc',
      },
    });
  }

  async getSavingsHistory(userId: string) {
    const mandatorySavings = await this.prisma.mandatorySaving.findMany({
      where: { userId },
      include: {
        payment: {
          select: {
            id: true,
            createdAt: true,
            status: true,
            paymentMethod: true,
          },
        },
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    const voluntarySavings = await this.prisma.voluntarySaving.findMany({
      where: { userId },
      include: {
        payment: {
          select: {
            id: true,
            createdAt: true,
            status: true,
            paymentMethod: true,
          },
        },
      },
    });

    const voluntaryWithdrawals = await this.prisma.withdrawal.findMany({
      where: { userId, status: 'APPROVED', savingType: 'Sukarela' },
      select: {
        id: true,
        nominal: true,
        createdAt: true,
        paymentMethod: true,
      },
    });

    const combinedVoluntary = [
      ...voluntarySavings.map((vs) => ({
        id: vs.id,
        nominal: Number(vs.nominal),
        createdAt: vs.createdAt,
        payment: vs.payment,
      })),
      ...voluntaryWithdrawals.map((vw) => ({
        id: vw.id,
        nominal: -Number(vw.nominal),
        createdAt: vw.createdAt,
        payment: {
          id: vw.id,
          createdAt: vw.createdAt,
          status: 'APPROVED',
          paymentMethod: vw.paymentMethod,
        },
      })),
    ].sort((a, b) => new Date(b.payment?.createdAt || b.createdAt).getTime() - new Date(a.payment?.createdAt || a.createdAt).getTime());

    return {
      userId,
      mandatorySavings: mandatorySavings.map((ms) => ({
        id: ms.id,
        month: ms.month,
        year: ms.year,
        nominal: Number(ms.nominal),
        status: ms.status,
        paidAt: ms.paidAt,
        payment: ms.payment,
      })),
      voluntarySavings: combinedVoluntary,
    };
  }

  /**
   * Compare every stored savings total with the total derived from
   * transactions (approved payments - approved withdrawals). Read only.
   */
  async previewSavingsSync(): Promise<SavingsSyncPreview> {
    const computation = await this.computeSavingsSync(this.prisma);

    return {
      totalStored: computation.totalStored.toNumber(),
      totalComputed: computation.totalComputed.toNumber(),
      difference: computation.totalComputed
        .minus(computation.totalStored)
        .toNumber(),
      changes: computation.changes,
    };
  }

  /**
   * Recompute every savings total from transactions and update only the rows
   * that differ (creating missing savings rows). Members are notified in-app;
   * emails are sent in the background when `notifyMembers` is true.
   */
  async applySavingsSync(
    adminId: string,
    adminName: string | undefined,
    notifyMembers = true,
  ): Promise<SavingsSyncResult> {
    const syncedAt = new Date();

    const computation = await this.prisma.$transaction(
      async (tx) => {
        // Block concurrent writers of "savings" (approvals, admin
        // transactions, corrections) until this sync commits so no increment
        // made in the meantime is overwritten. Plain reads are not blocked.
        await tx.$executeRaw`LOCK TABLE "savings" IN SHARE ROW EXCLUSIVE MODE`;

        const result = await this.computeSavingsSync(tx);

        for (const row of result.rows) {
          if (row.hasSavingsRow) {
            await tx.saving.update({
              where: { userId: row.userId },
              data: { total: row.computed },
            });
          } else {
            await tx.saving.create({
              data: { userId: row.userId, total: row.computed },
            });
          }
        }

        return result;
      },
      { maxWait: 10000, timeout: 60000 },
    );

    const { changes } = computation;
    const totalBefore = computation.totalStored.toNumber();
    const totalAfter = computation.totalComputed.toNumber();

    this.logger.log(
      `Savings sync by admin ${adminId}: ${changes.length} saldo diperbarui (total ${totalBefore} -> ${totalAfter})`,
    );

    if (changes.length > 0) {
      await this.notifySyncChanges(changes, adminName, totalBefore, totalAfter);
    }

    const emailQueued = notifyMembers
      ? this.queueSyncEmails(
          changes
            .filter((change) => change.email)
            .map((change) => ({
              email: change.email,
              name: change.name,
              totalBefore: change.stored,
              totalAfter: change.computed,
              syncedAt,
            })),
        )
      : 0;

    const message =
      changes.length > 0
        ? `Sinkronisasi selesai: ${changes.length} saldo anggota disesuaikan dengan catatan transaksi.${emailQueued > 0 ? ` ${emailQueued} email pemberitahuan sedang dikirim.` : ''}`
        : 'Semua saldo sudah sesuai dengan catatan transaksi. Tidak ada perubahan.';

    return {
      success: true,
      message,
      updated: changes.length,
      totalBefore,
      totalAfter,
      changes,
      emailQueued,
    };
  }

  /**
   * Stored vs computed totals for every user that has a savings row or any
   * approved transaction, using aggregate queries (no per-user queries).
   */
  private async computeSavingsSync(
    client: Prisma.TransactionClient,
  ): Promise<SavingsSyncComputation> {
    const savings = await client.saving.findMany({
      select: { userId: true, total: true },
    });
    const paymentSums = await client.payment.groupBy({
      by: ['userId'],
      where: { status: 'APPROVED' },
      _sum: { nominal: true },
    });
    const withdrawalSums = await client.withdrawal.groupBy({
      by: ['userId'],
      where: { status: 'APPROVED' },
      _sum: { nominal: true },
    });

    const zero = new Prisma.Decimal(0);
    const storedByUser = new Map<string, Prisma.Decimal>(
      savings.map((saving) => [saving.userId, saving.total]),
    );
    const paidByUser = new Map<string, Prisma.Decimal>(
      paymentSums.map((sum) => [sum.userId, sum._sum.nominal ?? zero]),
    );
    const withdrawnByUser = new Map<string, Prisma.Decimal>(
      withdrawalSums.map((sum) => [sum.userId, sum._sum.nominal ?? zero]),
    );
    const userIds = new Set<string>([
      ...storedByUser.keys(),
      ...paidByUser.keys(),
      ...withdrawnByUser.keys(),
    ]);

    let totalStored = zero;
    let totalComputed = zero;
    const rows: SavingsSyncRow[] = [];

    for (const userId of userIds) {
      const stored = storedByUser.get(userId) ?? zero;
      const computed = (paidByUser.get(userId) ?? zero).minus(
        withdrawnByUser.get(userId) ?? zero,
      );

      totalStored = totalStored.plus(stored);
      totalComputed = totalComputed.plus(computed);

      if (!computed.equals(stored)) {
        rows.push({
          userId,
          stored,
          computed,
          hasSavingsRow: storedByUser.has(userId),
        });
      }
    }

    const users =
      rows.length > 0
        ? await client.user.findMany({
            where: { id: { in: rows.map((row) => row.userId) } },
            select: {
              id: true,
              name: true,
              email: true,
              nim: true,
              angkatan: true,
            },
          })
        : [];
    const usersById = new Map(users.map((user) => [user.id, user]));

    const changes: SavingsSyncChange[] = rows
      .map((row) => {
        const user = usersById.get(row.userId);
        return {
          userId: row.userId,
          name: user?.name ?? '',
          email: user?.email ?? '',
          nim: user?.nim ?? null,
          angkatan: user?.angkatan ?? null,
          stored: row.stored.toNumber(),
          computed: row.computed.toNumber(),
          difference: row.computed.minus(row.stored).toNumber(),
        };
      })
      .sort(
        (a, b) =>
          Math.abs(b.difference) - Math.abs(a.difference) ||
          a.name.localeCompare(b.name, 'id'),
      );

    return { totalStored, totalComputed, rows, changes };
  }

  /** In-app notifications after a committed sync (never throws). */
  private async notifySyncChanges(
    changes: SavingsSyncChange[],
    adminName: string | undefined,
    totalBefore: number,
    totalAfter: number,
  ): Promise<void> {
    try {
      await this.notificationsService.createMany(
        changes.map(
          (change): CreateNotificationDto => ({
            type: 'system',
            title: 'Penyesuaian Saldo Simpanan',
            message: `Total saldo simpanan Anda disesuaikan dengan catatan transaksi: ${formatRupiah(change.stored)} → ${formatRupiah(change.computed)}.`,
            actionUrl: MEMBER_SAVINGS_URL,
            userId: change.userId,
          }),
        ),
      );
    } catch (error) {
      this.logger.error(
        `Gagal membuat notifikasi anggota untuk sinkronisasi saldo: ${describeError(error)}`,
      );
    }

    const names = changes
      .slice(0, ADMIN_SUMMARY_NAME_LIMIT)
      .map((change) => change.name || change.userId)
      .join(', ');
    const others =
      changes.length > ADMIN_SUMMARY_NAME_LIMIT
        ? ` dan ${changes.length - ADMIN_SUMMARY_NAME_LIMIT} lainnya`
        : '';

    try {
      await this.notificationsService.create({
        type: 'system',
        title: 'Sinkronisasi Saldo Simpanan',
        message: `${adminName || 'Admin'} menyinkronkan total keuangan: ${changes.length} saldo anggota disesuaikan dengan catatan transaksi (${names}${others}). Total ${formatRupiah(totalBefore)} → ${formatRupiah(totalAfter)}.`,
        actionUrl: ADMIN_FINANCE_URL,
        isAdminNotification: true,
      });
    } catch (error) {
      this.logger.error(
        `Gagal membuat notifikasi admin untuk sinkronisasi saldo: ${describeError(error)}`,
      );
    }
  }

  /**
   * Queue sync emails without blocking the caller. Returns the number of
   * emails queued.
   */
  private queueSyncEmails(jobs: SyncEmailJob[]): number {
    if (jobs.length === 0) {
      return 0;
    }

    this.emailQueue = this.emailQueue
      .then(() => this.sendSyncEmails(jobs))
      .catch((error: unknown) => {
        this.logger.error(
          `Pengiriman email penyesuaian saldo terhenti: ${describeError(error)}`,
        );
      });

    return jobs.length;
  }

  private async sendSyncEmails(jobs: SyncEmailJob[]): Promise<void> {
    let failed = 0;

    for (const job of jobs) {
      try {
        const sent = await this.emailService.sendSavingsSyncNotification(
          job.email,
          job.name,
          job.totalBefore,
          job.totalAfter,
          job.syncedAt,
        );
        if (!sent) {
          failed += 1;
          this.logger.warn(
            `Gagal mengirim email penyesuaian saldo ke ${job.email}`,
          );
        }
      } catch (error) {
        failed += 1;
        this.logger.error(
          `Gagal mengirim email penyesuaian saldo ke ${job.email}: ${describeError(error)}`,
        );
      }

      // Pause after every send so consecutive emails (also across queued
      // sync batches) are at least SYNC_EMAIL_INTERVAL_MS apart.
      await this.wait(SYNC_EMAIL_INTERVAL_MS);
    }

    this.logger.log(
      `Email penyesuaian saldo terkirim: ${jobs.length - failed}/${jobs.length}`,
    );
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
