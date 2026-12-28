import { Test, TestingModule } from '@nestjs/testing';
import { Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  SavingsService,
  SavingsSyncChange,
  SYNC_EMAIL_INTERVAL_MS,
} from './savings.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { CreateNotificationDto } from '../notifications/dto/create-notification.dto';

const D = (value: number | string) => new Prisma.Decimal(value);

interface SavingWriteArgs {
  where?: { userId: string };
  data: { userId?: string; total: Prisma.Decimal };
}

type TransactionCallback = (tx: unknown) => Promise<unknown>;

describe('SavingsService', () => {
  let service: SavingsService;

  const savingUpdate = jest.fn<Promise<unknown>, [SavingWriteArgs]>();
  const savingCreate = jest.fn<Promise<unknown>, [SavingWriteArgs]>();
  const createMany = jest.fn<Promise<number>, [CreateNotificationDto[]]>();
  const createNotification = jest.fn<Promise<unknown>, [CreateNotificationDto]>();
  const sendSavingsSyncNotification = jest.fn<
    Promise<boolean>,
    [string, string, number, number, Date]
  >();

  const mockPrisma = {
    saving: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: savingUpdate,
      create: savingCreate,
    },
    payment: { findMany: jest.fn(), groupBy: jest.fn() },
    withdrawal: { findMany: jest.fn(), groupBy: jest.fn() },
    user: { findMany: jest.fn() },
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  };

  const mockNotificationsService = {
    create: createNotification,
    createMany,
  };

  const mockEmailService = { sendSavingsSyncNotification };

  const users = {
    b: {
      id: 'user-b',
      name: 'Budi',
      email: 'budi@example.com',
      nim: '2002',
      angkatan: '2021',
    },
    c: {
      id: 'user-c',
      name: 'Citra',
      email: 'citra@example.com',
      nim: null,
      angkatan: null,
    },
    d: {
      id: 'user-d',
      name: 'Dewi',
      email: 'dewi@example.com',
      nim: '2004',
      angkatan: '2022',
    },
  };

  /**
   * a: stored 100000 = 150000 - 50000            -> unchanged
   * b: stored  50000, payments 80000             -> +30000 (update)
   * c: no savings row, payments 25000.50         -> +25000.5 (create)
   * d: stored  10000, no transactions            -> -10000 (update)
   * e: no savings row, 10000 - 10000 = 0         -> unchanged (no row created)
   */
  const arrangeSyncData = () => {
    mockPrisma.saving.findMany.mockResolvedValue([
      { userId: 'user-a', total: D(100000) },
      { userId: 'user-b', total: D(50000) },
      { userId: 'user-d', total: D(10000) },
    ]);
    mockPrisma.payment.groupBy.mockResolvedValue([
      { userId: 'user-a', _sum: { nominal: D(150000) } },
      { userId: 'user-b', _sum: { nominal: D(80000) } },
      { userId: 'user-c', _sum: { nominal: D('25000.50') } },
      { userId: 'user-e', _sum: { nominal: D(10000) } },
    ]);
    mockPrisma.withdrawal.groupBy.mockResolvedValue([
      { userId: 'user-a', _sum: { nominal: D(50000) } },
      { userId: 'user-e', _sum: { nominal: D(10000) } },
    ]);
    mockPrisma.user.findMany.mockResolvedValue([users.b, users.c, users.d]);
  };

  const expectedChanges: SavingsSyncChange[] = [
    {
      userId: 'user-b',
      name: 'Budi',
      email: 'budi@example.com',
      nim: '2002',
      angkatan: '2021',
      stored: 50000,
      computed: 80000,
      difference: 30000,
    },
    {
      userId: 'user-c',
      name: 'Citra',
      email: 'citra@example.com',
      nim: null,
      angkatan: null,
      stored: 0,
      computed: 25000.5,
      difference: 25000.5,
    },
    {
      userId: 'user-d',
      name: 'Dewi',
      email: 'dewi@example.com',
      nim: '2004',
      angkatan: '2022',
      stored: 10000,
      computed: 0,
      difference: -10000,
    },
  ];

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SavingsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: NotificationsService, useValue: mockNotificationsService },
        { provide: EmailService, useValue: mockEmailService },
      ],
    }).compile();

    service = module.get<SavingsService>(SavingsService);

    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    mockPrisma.$transaction.mockImplementation(
      (callback: TransactionCallback) => callback(mockPrisma),
    );
    mockPrisma.$executeRaw.mockResolvedValue(0);
    savingUpdate.mockResolvedValue({});
    savingCreate.mockResolvedValue({});
    createMany.mockResolvedValue(3);
    createNotification.mockResolvedValue({});
    sendSavingsSyncNotification.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('getSavingsBreakdown', () => {
    it('keeps the response shape and values after the util refactor', async () => {
      mockPrisma.saving.findUnique.mockResolvedValue({
        id: 'saving-1',
        userId: 'user-1',
        total: D(170000),
      });
      mockPrisma.payment.findMany.mockResolvedValue([
        { nominal: D(100000), description: 'Simpanan Pokok' },
        { nominal: D(50000), description: 'Simpanan Wajib Januari' },
        { nominal: D(50000), description: null },
      ]);
      mockPrisma.withdrawal.findMany.mockResolvedValue([
        { nominal: D(10000), savingType: 'Sukarela' },
        { nominal: D(20000), savingType: 'Semua' },
      ]);

      const result = await service.getSavingsBreakdown('user-1');

      expect(result).toStrictEqual({
        total: 170000,
        breakdown: { pokok: 89474, wajib: 44737, sukarela: 35789 },
        details: [
          { type: 'Simpanan Pokok', amount: 89474 },
          { type: 'Simpanan Wajib', amount: 44737 },
          { type: 'Simpanan Sukarela', amount: 35789 },
        ],
      });
      expect(mockPrisma.payment.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', status: 'APPROVED' },
        select: { nominal: true, description: true },
      });
      expect(mockPrisma.withdrawal.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', status: 'APPROVED' },
        select: { nominal: true, savingType: true },
      });
    });

    it('throws NotFoundException when the member has no savings row', async () => {
      mockPrisma.saving.findUnique.mockResolvedValue(null);

      await expect(service.getSavingsBreakdown('user-1')).rejects.toThrow(
        new NotFoundException('Savings account not found'),
      );
    });
  });

  describe('previewSavingsSync', () => {
    it('compares stored totals with totals computed by aggregate queries', async () => {
      arrangeSyncData();

      const result = await service.previewSavingsSync();

      expect(result).toEqual({
        totalStored: 160000,
        totalComputed: 205000.5,
        difference: 45000.5,
        changes: expectedChanges,
      });
      expect(mockPrisma.payment.groupBy).toHaveBeenCalledWith({
        by: ['userId'],
        where: { status: 'APPROVED' },
        _sum: { nominal: true },
      });
      expect(mockPrisma.withdrawal.groupBy).toHaveBeenCalledWith({
        by: ['userId'],
        where: { status: 'APPROVED' },
        _sum: { nominal: true },
      });
      // No N+1: one user lookup for the changed rows, no per-user queries.
      expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.payment.findMany).not.toHaveBeenCalled();
      expect(mockPrisma.withdrawal.findMany).not.toHaveBeenCalled();
    });

    it('is read only', async () => {
      arrangeSyncData();

      await service.previewSavingsSync();

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(savingUpdate).not.toHaveBeenCalled();
      expect(savingCreate).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
      expect(sendSavingsSyncNotification).not.toHaveBeenCalled();
    });

    it('returns no changes when every total matches', async () => {
      mockPrisma.saving.findMany.mockResolvedValue([
        { userId: 'user-a', total: D('100.10') },
      ]);
      mockPrisma.payment.groupBy.mockResolvedValue([
        { userId: 'user-a', _sum: { nominal: D('100.1') } },
      ]);
      mockPrisma.withdrawal.groupBy.mockResolvedValue([]);

      const result = await service.previewSavingsSync();

      expect(result).toEqual({
        totalStored: 100.1,
        totalComputed: 100.1,
        difference: 0,
        changes: [],
      });
      expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
    });
  });

  describe('applySavingsSync', () => {
    it('locks savings and updates only the differing rows in one transaction', async () => {
      arrangeSyncData();

      await service.applySavingsSync('admin-1', 'Admin Satu', false);

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(
        mockPrisma.$executeRaw.mock.invocationCallOrder[0],
      ).toBeLessThan(mockPrisma.saving.findMany.mock.invocationCallOrder[0]);

      const updates = savingUpdate.mock.calls.map(([args]) => ({
        userId: args.where?.userId,
        total: args.data.total.toString(),
      }));
      expect(updates).toEqual([
        { userId: 'user-b', total: '80000' },
        { userId: 'user-d', total: '0' },
      ]);

      const creates = savingCreate.mock.calls.map(([args]) => ({
        userId: args.data.userId,
        total: args.data.total.toString(),
      }));
      expect(creates).toEqual([{ userId: 'user-c', total: '25000.5' }]);
    });

    it('returns the contract response', async () => {
      arrangeSyncData();

      const result = await service.applySavingsSync('admin-1', 'Admin Satu');

      expect(result).toEqual({
        success: true,
        message: expect.stringContaining('3 saldo anggota') as unknown,
        updated: 3,
        totalBefore: 160000,
        totalAfter: 205000.5,
        changes: expectedChanges,
        emailQueued: 3,
      });
      expect(result).not.toHaveProperty('data');
    });

    it('creates one in-app notification per changed member and one admin summary', async () => {
      arrangeSyncData();

      await service.applySavingsSync('admin-1', 'Admin Satu', false);

      expect(createMany).toHaveBeenCalledTimes(1);
      const [memberNotifications] = createMany.mock.calls[0];
      expect(memberNotifications.map((n) => n.userId)).toEqual([
        'user-b',
        'user-c',
        'user-d',
      ]);
      memberNotifications.forEach((notification) => {
        expect(notification.type).toBe('system');
        expect(notification.title).toBe('Penyesuaian Saldo Simpanan');
        expect(notification.actionUrl).toBe('/saldo');
        expect(notification.isAdminNotification).toBeUndefined();
      });
      expect(memberNotifications[0].message).toContain('Rp 50.000');
      expect(memberNotifications[0].message).toContain('Rp 80.000');

      expect(createNotification).toHaveBeenCalledTimes(1);
      const [adminNotification] = createNotification.mock.calls[0];
      expect(adminNotification.isAdminNotification).toBe(true);
      expect(adminNotification.userId).toBeUndefined();
      expect(adminNotification.actionUrl).toBe('/admin/keuangan');
      expect(adminNotification.message).toContain('Admin Satu');
      expect(adminNotification.message).toContain('3 saldo anggota');
      expect(adminNotification.message).toContain('Budi');
    });

    it('sends no email when notifyMembers is false', async () => {
      jest.useFakeTimers();
      arrangeSyncData();

      const result = await service.applySavingsSync('admin-1', 'Admin', false);
      await jest.runAllTimersAsync();

      expect(result.emailQueued).toBe(0);
      expect(result.message).not.toContain('email');
      expect(sendSavingsSyncNotification).not.toHaveBeenCalled();
    });

    it('sends emails in the background, at least 600 ms apart', async () => {
      jest.useFakeTimers();
      arrangeSyncData();

      const result = await service.applySavingsSync('admin-1', 'Admin', true);
      expect(result.emailQueued).toBe(3);
      expect(result.message).toContain('3 email');

      await jest.advanceTimersByTimeAsync(0);
      expect(sendSavingsSyncNotification).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(SYNC_EMAIL_INTERVAL_MS - 1);
      expect(sendSavingsSyncNotification).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      expect(sendSavingsSyncNotification).toHaveBeenCalledTimes(2);

      await jest.advanceTimersByTimeAsync(SYNC_EMAIL_INTERVAL_MS);
      expect(sendSavingsSyncNotification).toHaveBeenCalledTimes(3);

      const calls = sendSavingsSyncNotification.mock.calls.map(
        ([to, name, before, after]) => ({ to, name, before, after }),
      );
      expect(calls).toEqual([
        { to: 'budi@example.com', name: 'Budi', before: 50000, after: 80000 },
        { to: 'citra@example.com', name: 'Citra', before: 0, after: 25000.5 },
        { to: 'dewi@example.com', name: 'Dewi', before: 10000, after: 0 },
      ]);
    });

    it('does not wait for the emails before responding', async () => {
      arrangeSyncData();
      sendSavingsSyncNotification.mockReturnValue(
        new Promise<boolean>(() => undefined),
      );

      const result = await service.applySavingsSync('admin-1', 'Admin', true);

      expect(result.updated).toBe(3);
      expect(result.emailQueued).toBe(3);
    });

    it('keeps sending the remaining emails when one fails', async () => {
      jest.useFakeTimers();
      arrangeSyncData();
      sendSavingsSyncNotification
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('rate limited'))
        .mockResolvedValueOnce(true);

      await service.applySavingsSync('admin-1', 'Admin', true);
      await jest.runAllTimersAsync();

      expect(sendSavingsSyncNotification).toHaveBeenCalledTimes(3);
    });

    it('still succeeds when the in-app notifications fail after commit', async () => {
      arrangeSyncData();
      createMany.mockRejectedValue(new Error('db down'));
      createNotification.mockRejectedValue(new Error('db down'));

      const result = await service.applySavingsSync('admin-1', 'Admin', false);

      expect(result.success).toBe(true);
      expect(result.updated).toBe(3);
    });

    it('writes and sends nothing when every total already matches', async () => {
      jest.useFakeTimers();
      mockPrisma.saving.findMany.mockResolvedValue([
        { userId: 'user-a', total: D(100000) },
      ]);
      mockPrisma.payment.groupBy.mockResolvedValue([
        { userId: 'user-a', _sum: { nominal: D(100000) } },
      ]);
      mockPrisma.withdrawal.groupBy.mockResolvedValue([]);

      const result = await service.applySavingsSync('admin-1', 'Admin', true);
      await jest.runAllTimersAsync();

      expect(result).toEqual({
        success: true,
        message:
          'Semua saldo sudah sesuai dengan catatan transaksi. Tidak ada perubahan.',
        updated: 0,
        totalBefore: 100000,
        totalAfter: 100000,
        changes: [],
        emailQueued: 0,
      });
      expect(savingUpdate).not.toHaveBeenCalled();
      expect(savingCreate).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
      expect(createNotification).not.toHaveBeenCalled();
      expect(sendSavingsSyncNotification).not.toHaveBeenCalled();
    });
  });
});
