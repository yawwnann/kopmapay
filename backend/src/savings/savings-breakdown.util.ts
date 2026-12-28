import { Prisma } from '@prisma/client';

/**
 * Per-type savings balances.
 *
 * Per-type balances are NOT stored in the database. They are always derived
 * from APPROVED payments and APPROVED withdrawals, so these helpers are the
 * single source of truth for the classification rules.
 */
export interface SavingsBreakdownValues {
  pokok: number;
  wajib: number;
  sukarela: number;
}

/** A Decimal column value as returned by Prisma, or a plain number/string. */
export type SavingsAmount = Prisma.Decimal | number | string;

export interface BreakdownPaymentInput {
  nominal: SavingsAmount;
  description?: string | null;
}

export interface BreakdownWithdrawalInput {
  nominal: SavingsAmount;
  savingType: string;
}

export interface SavingsAmountInput {
  nominal: SavingsAmount;
}

/**
 * Every admin correction payment description starts with this prefix
 * (e.g. "Koreksi Simpanan Wajib"). Corrections are not real monthly deposits,
 * so the pemutihan (5 months unpaid wajib) checks ignore them.
 */
export const CORRECTION_DESCRIPTION_PREFIX = 'Koreksi';

export function isCorrectionDescription(description?: string | null): boolean {
  return (description || '').startsWith(CORRECTION_DESCRIPTION_PREFIX);
}

/**
 * Derive the per-type breakdown from approved payments and withdrawals.
 *
 * - Payment classification: description contains "pokok" -> pokok,
 *   otherwise contains "wajib" -> wajib, otherwise sukarela (case-insensitive).
 * - Withdrawals subtract by `savingType`. "Semua" is split proportionally to
 *   the running breakdown (each share rounded with Math.round).
 *
 * The arithmetic and iteration order are intentionally kept identical to the
 * original inline implementation of SavingsService.getSavingsBreakdown.
 * Note: because "Semua" is split against the running breakdown, adding a new
 * payment can change how an older "Semua" withdrawal is split across types.
 */
export function calculateSavingsBreakdown(
  payments: readonly BreakdownPaymentInput[],
  withdrawals: readonly BreakdownWithdrawalInput[],
): SavingsBreakdownValues {
  const breakdown: SavingsBreakdownValues = {
    pokok: 0,
    wajib: 0,
    sukarela: 0,
  };

  payments.forEach((payment) => {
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

  withdrawals.forEach((withdrawal) => {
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

/** Exact (Decimal) sum of amounts. */
export function sumSavingsAmounts(
  items: readonly SavingsAmountInput[],
): Prisma.Decimal {
  return items.reduce(
    (sum, item) => sum.plus(item.nominal),
    new Prisma.Decimal(0),
  );
}

/**
 * Total balance = sum(approved payments) - sum(approved withdrawals),
 * computed with Decimal arithmetic so it matches the DB value exactly.
 */
export function calculateSavingsTotal(
  payments: readonly SavingsAmountInput[],
  withdrawals: readonly SavingsAmountInput[],
): Prisma.Decimal {
  return sumSavingsAmounts(payments).minus(sumSavingsAmounts(withdrawals));
}
