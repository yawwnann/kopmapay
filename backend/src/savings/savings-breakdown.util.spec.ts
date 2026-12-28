import { Prisma } from '@prisma/client';
import * as fc from 'fast-check';
import {
  BreakdownPaymentInput,
  BreakdownWithdrawalInput,
  CORRECTION_DESCRIPTION_PREFIX,
  SavingsBreakdownValues,
  calculateSavingsBreakdown,
  calculateSavingsTotal,
  isCorrectionDescription,
} from './savings-breakdown.util';

const D = (value: number | string) => new Prisma.Decimal(value);

/**
 * Verbatim copy of the inline logic SavingsService.getSavingsBreakdown used
 * before the refactor. Used as the reference oracle.
 */
function legacyBreakdown(
  approvedPayments: BreakdownPaymentInput[],
  approvedWithdrawals: BreakdownWithdrawalInput[],
): SavingsBreakdownValues {
  const breakdown = {
    pokok: 0,
    wajib: 0,
    sukarela: 0,
  };

  approvedPayments.forEach((payment) => {
    const desc = (payment.description || '').toLowerCase();
    const amount = Number(payment.nominal);

    if (desc.includes('pokok')) {
      breakdown.pokok += amount;
    } else if (desc.includes('wajib')) {
      breakdown.wajib += amount;
    } else {
      breakdown.sukarela += amount;
    }
  });

  approvedWithdrawals.forEach((withdrawal) => {
    const amount = Number(withdrawal.nominal);
    const type = withdrawal.savingType.toLowerCase();

    if (type === 'semua') {
      const currentTotal =
        breakdown.pokok + breakdown.wajib + breakdown.sukarela;
      if (currentTotal > 0) {
        breakdown.pokok -= Math.round(
          (amount * breakdown.pokok) / currentTotal,
        );
        breakdown.wajib -= Math.round(
          (amount * breakdown.wajib) / currentTotal,
        );
        breakdown.sukarela -= Math.round(
          (amount * breakdown.sukarela) / currentTotal,
        );
      }
    } else if (type === 'pokok') {
      breakdown.pokok -= amount;
    } else if (type === 'wajib') {
      breakdown.wajib -= amount;
    } else {
      breakdown.sukarela -= amount;
    }
  });

  return breakdown;
}

describe('savings-breakdown.util', () => {
  describe('calculateSavingsBreakdown', () => {
    it('classifies payments by description keywords (pokok > wajib > sukarela)', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(100000), description: 'Simpanan Pokok' },
          { nominal: D(25000), description: 'SIMPANAN WAJIB Januari' },
          { nominal: D(5000), description: 'pokok dan wajib' },
          { nominal: D(10000), description: 'Simpanan Sukarela' },
          { nominal: D(2000), description: 'Admin deposit' },
          { nominal: D(3000), description: null },
          { nominal: D(4000), description: '' },
        ],
        [],
      );

      expect(result).toStrictEqual({
        pokok: 105000,
        wajib: 25000,
        sukarela: 19000,
      });
    });

    it('classifies admin correction descriptions into the matching type', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(1000), description: 'Koreksi Simpanan Pokok' },
          { nominal: D(2000), description: 'Koreksi Simpanan Wajib' },
          { nominal: D(3000), description: 'Koreksi Simpanan Sukarela' },
        ],
        [],
      );

      expect(result).toStrictEqual({ pokok: 1000, wajib: 2000, sukarela: 3000 });
    });

    it('subtracts withdrawals by saving type (unknown types count as sukarela)', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(100000), description: 'Simpanan Pokok' },
          { nominal: D(60000), description: 'Simpanan Wajib' },
          { nominal: D(40000), description: 'Simpanan Sukarela' },
        ],
        [
          { nominal: D(10000), savingType: 'Pokok' },
          { nominal: D(20000), savingType: 'Wajib' },
          { nominal: D(5000), savingType: 'Sukarela' },
          { nominal: D(1000), savingType: 'Lainnya' },
        ],
      );

      expect(result).toStrictEqual({
        pokok: 90000,
        wajib: 40000,
        sukarela: 34000,
      });
    });

    it('splits "Semua" withdrawals proportionally with Math.round', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(50000), description: 'Simpanan Pokok' },
          { nominal: D(30000), description: 'Simpanan Wajib' },
          { nominal: D(20000), description: 'Simpanan Sukarela' },
        ],
        [{ nominal: D(10000), savingType: 'Semua' }],
      );

      expect(result).toStrictEqual({ pokok: 45000, wajib: 27000, sukarela: 18000 });
    });

    it('rounds every "Semua" share separately (shares may not add up to the amount)', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(100), description: 'Simpanan Pokok' },
          { nominal: D(100), description: 'Simpanan Wajib' },
          { nominal: D(100), description: 'Simpanan Sukarela' },
        ],
        [{ nominal: D(100), savingType: 'Semua' }],
      );

      // round(33.33) = 33 for each type: 99 subtracted instead of 100.
      expect(result).toStrictEqual({ pokok: 67, wajib: 67, sukarela: 67 });
    });

    it('splits "Semua" against the running breakdown (withdrawal order matters)', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D(100), description: 'Simpanan Pokok' },
          { nominal: D(100), description: 'Simpanan Wajib' },
        ],
        [
          { nominal: D(100), savingType: 'Pokok' },
          { nominal: D(50), savingType: 'Semua' },
        ],
      );

      expect(result).toStrictEqual({ pokok: 0, wajib: 50, sukarela: 0 });
    });

    it('ignores "Semua" withdrawals while the running total is not positive', () => {
      const result = calculateSavingsBreakdown(
        [],
        [{ nominal: D(5000), savingType: 'Semua' }],
      );

      expect(result).toStrictEqual({ pokok: 0, wajib: 0, sukarela: 0 });
    });

    it('documents that a later correction payment re-splits an older "Semua" withdrawal', () => {
      const payments = [
        { nominal: D(100), description: 'Simpanan Pokok' },
        { nominal: D(100), description: 'Simpanan Wajib' },
      ];
      const withdrawals = [{ nominal: D(100), savingType: 'Semua' }];

      expect(calculateSavingsBreakdown(payments, withdrawals)).toStrictEqual({
        pokok: 50,
        wajib: 50,
        sukarela: 0,
      });

      // +10 pokok correction: the old "Semua" withdrawal is now split 52/48,
      // so pokok ends at 58 (not 60) and wajib at 52 (not 50).
      expect(
        calculateSavingsBreakdown(
          [
            ...payments,
            { nominal: D(10), description: 'Koreksi Simpanan Pokok' },
          ],
          withdrawals,
        ),
      ).toStrictEqual({ pokok: 58, wajib: 52, sukarela: 0 });
    });

    it('accepts Decimal, number and string amounts', () => {
      const result = calculateSavingsBreakdown(
        [
          { nominal: D('1500.25'), description: 'Simpanan Pokok' },
          { nominal: 2000, description: 'Simpanan Wajib' },
          { nominal: '300.5', description: 'Simpanan Sukarela' },
        ],
        [{ nominal: '0.25', savingType: 'Pokok' }],
      );

      expect(result).toStrictEqual({ pokok: 1500, wajib: 2000, sukarela: 300.5 });
    });

    it('matches the pre-refactor inline implementation exactly (property based)', () => {
      const amount = fc.oneof(
        fc
          .integer({ min: 1, max: 100_000_000 })
          .map((cents) => D(cents).dividedBy(100)),
        fc.integer({ min: 1, max: 5_000_000 }).map((value) => D(value)),
      );
      const payment = fc.record({
        nominal: amount,
        description: fc.option(
          fc.constantFrom(
            'Simpanan Pokok',
            'Simpanan Wajib',
            'Simpanan Sukarela',
            'Koreksi Simpanan Pokok',
            'Koreksi Simpanan Wajib',
            'Koreksi Simpanan Sukarela',
            'POKOK & wajib',
            'Admin deposit',
            '',
          ),
          { nil: null },
        ),
      });
      const withdrawal = fc.record({
        nominal: amount,
        savingType: fc.constantFrom('Pokok', 'Wajib', 'Sukarela', 'Semua'),
      });

      fc.assert(
        fc.property(
          fc.array(payment, { maxLength: 30 }),
          fc.array(withdrawal, { maxLength: 15 }),
          (payments, withdrawals) => {
            const actual = calculateSavingsBreakdown(payments, withdrawals);
            const expected = legacyBreakdown(payments, withdrawals);

            expect(actual).toStrictEqual(expected);
            expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
          },
        ),
        { numRuns: 300 },
      );
    });
  });

  describe('calculateSavingsTotal', () => {
    it('returns approved payments minus approved withdrawals as an exact Decimal', () => {
      const total = calculateSavingsTotal(
        [{ nominal: D('0.1') }, { nominal: D('0.2') }, { nominal: 1000 }],
        [{ nominal: '0.3' }, { nominal: D(250) }],
      );

      expect(total).toBeInstanceOf(Prisma.Decimal);
      expect(total.toString()).toBe('750');
    });

    it('can be negative and is zero for no transactions', () => {
      expect(
        calculateSavingsTotal([{ nominal: D(100) }], [{ nominal: D(150) }]).toNumber(),
      ).toBe(-50);
      expect(calculateSavingsTotal([], []).toNumber()).toBe(0);
    });
  });

  describe('isCorrectionDescription', () => {
    it('detects descriptions that start with the correction prefix', () => {
      expect(CORRECTION_DESCRIPTION_PREFIX).toBe('Koreksi');
      expect(isCorrectionDescription('Koreksi Simpanan Wajib')).toBe(true);
      expect(isCorrectionDescription('Koreksi Simpanan Pokok')).toBe(true);
      expect(isCorrectionDescription('Simpanan Wajib')).toBe(false);
      expect(isCorrectionDescription('Simpanan Wajib (Koreksi)')).toBe(false);
      expect(isCorrectionDescription(null)).toBe(false);
      expect(isCorrectionDescription(undefined)).toBe(false);
    });
  });
});
