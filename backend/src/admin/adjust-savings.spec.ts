import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { AdminTransactionsService } from './admin-transactions.service';
import { AdminAdjustSavingsDto } from './dto/admin-transaction.dto';

const decimal = (value: number) => new Prisma.Decimal(value);

describe('AdminTransactionsService.adjustSavings', () => {
  let service: AdminTransactionsService;
  let mockTx: any;
  let mockPrisma: any;
  let mockEmail: any;
  let mockNotificationsService: any;
  let mockGateway: any;

  const user = {
    id: 'user-1',
    name: 'Budi Santoso',
    email: 'budi@example.com',
    isActive: true,
    role: 'ANGGOTA',
  };

  const baseDto: AdminAdjustSavingsDto = {
    userId: user.id,
    pokok: 120000,
    wajib: 50000,
    sukarela: 0,
    expectedPokok: 100000,
    expectedWajib: 0,
    expectedSukarela: 0,
    reason: 'Koreksi data simpanan mahasiswa',
  };

  beforeEach(async () => {
    mockTx = {
      saving: {
        findUnique: jest.fn().mockResolvedValue({ total: decimal(100000) }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      payment: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { nominal: decimal(100000), description: 'Simpanan Pokok' },
          ]),
        create: jest.fn(({ data }) =>
          Promise.resolve({
            id: `payment-${mockTx.payment.create.mock.calls.length}`,
            nominal: data.nominal,
            description: data.description,
          }),
        ),
      },
      withdrawal: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(({ data }) =>
          Promise.resolve({
            id: `withdrawal-${mockTx.withdrawal.create.mock.calls.length}`,
            nominal: data.nominal,
            savingType: data.savingType,
          }),
        ),
      },
    };
    mockPrisma = {
      user: { findUnique: jest.fn().mockResolvedValue(user) },
      $transaction: jest.fn((cb) => cb(mockTx)),
    };
    mockEmail = {
      sendSavingsAdjustmentNotification: jest.fn().mockResolvedValue(true),
    };
    mockNotificationsService = {
      create: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    };
    mockGateway = { broadcastCustomNotification: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminTransactionsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EmailService, useValue: mockEmail },
        { provide: NotificationsService, useValue: mockNotificationsService },
        { provide: NotificationsGateway, useValue: mockGateway },
      ],
    }).compile();

    service = module.get(AdminTransactionsService);
  });

  it('records correction payments, recomputes total, and emails the member', async () => {
    const result = await service.adjustSavings('admin-1', baseDto);

    expect(mockTx.payment.create).toHaveBeenCalledTimes(2);
    expect(mockTx.payment.create.mock.calls[0][0].data).toMatchObject({
      userId: user.id,
      nominal: decimal(20000),
      description: 'Koreksi Simpanan Pokok',
      status: 'APPROVED',
      verifiedBy: 'admin-1',
    });
    expect(mockTx.payment.create.mock.calls[1][0].data).toMatchObject({
      nominal: decimal(50000),
      description: 'Koreksi Simpanan Wajib',
    });
    expect(mockTx.withdrawal.create).not.toHaveBeenCalled();
    expect(mockTx.saving.upsert).toHaveBeenCalledWith({
      where: { userId: user.id },
      update: { total: decimal(170000) },
      create: { userId: user.id, total: decimal(170000) },
    });

    expect(result.before).toEqual({
      pokok: 100000,
      wajib: 0,
      sukarela: 0,
      total: 100000,
    });
    expect(result.after).toEqual({
      pokok: 120000,
      wajib: 50000,
      sukarela: 0,
      total: 170000,
    });
    expect(result.emailSent).toBe(true);
    expect(mockEmail.sendSavingsAdjustmentNotification).toHaveBeenCalledWith(
      user.email,
      user.name,
      result.before,
      result.after,
      baseDto.reason,
      expect.any(Date),
    );
    expect(mockNotificationsService.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'system', userId: user.id }),
    );
    expect(mockGateway.broadcastCustomNotification).toHaveBeenCalled();
  });

  it('records a correction withdrawal when a target balance decreases', async () => {
    mockTx.payment.findMany.mockResolvedValue([
      { nominal: decimal(100000), description: 'Simpanan Pokok' },
      { nominal: decimal(50000), description: 'Simpanan Wajib' },
    ]);
    mockTx.withdrawal.findMany.mockResolvedValue([
      { nominal: decimal(20000), savingType: 'Pokok' },
    ]);
    mockTx.saving.findUnique.mockResolvedValue({ total: decimal(130000) });

    const result = await service.adjustSavings('admin-1', {
      ...baseDto,
      pokok: 60000,
      wajib: 50000,
      expectedPokok: 80000,
      expectedWajib: 50000,
    });

    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(mockTx.withdrawal.create).toHaveBeenCalledTimes(1);
    expect(mockTx.withdrawal.create.mock.calls[0][0].data).toMatchObject({
      userId: user.id,
      nominal: decimal(20000),
      savingType: 'Pokok',
      status: 'APPROVED',
      reason: expect.stringContaining(baseDto.reason),
    });
    expect(mockTx.saving.upsert).toHaveBeenCalledWith({
      where: { userId: user.id },
      update: { total: decimal(110000) },
      create: { userId: user.id, total: decimal(110000) },
    });
    expect(result.after.pokok).toBe(60000);
  });

  it('rejects stale expected balances without writing or emailing', async () => {
    await expect(
      service.adjustSavings('admin-1', { ...baseDto, expectedPokok: 90000 }),
    ).rejects.toThrow(ConflictException);

    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(mockTx.withdrawal.create).not.toHaveBeenCalled();
    expect(mockTx.saving.upsert).not.toHaveBeenCalled();
    expect(mockEmail.sendSavingsAdjustmentNotification).not.toHaveBeenCalled();
  });

  it('does not send an email when the target equals the current balances', async () => {
    const result = await service.adjustSavings('admin-1', {
      ...baseDto,
      pokok: 100000,
      wajib: 0,
      sukarela: 0,
    });

    expect(result.emailSent).toBe(false);
    expect(result.correctionIds).toEqual([]);
    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(mockEmail.sendSavingsAdjustmentNotification).not.toHaveBeenCalled();
  });
});
