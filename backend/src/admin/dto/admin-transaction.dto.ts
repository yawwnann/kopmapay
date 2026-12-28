import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  IsDateString,
  Length,
  Max,
  Min,
} from 'class-validator';

export enum PaymentMethod {
  CASH = 'Cash',
  QRIS = 'QRIS',
  BANK_TRANSFER = 'BankTransfer',
}

export enum SavingType {
  POKOK = 'Pokok',
  WAJIB = 'Wajib',
  SUKARELA = 'Sukarela',
}

export enum WithdrawalPaymentMethod {
  CASH = 'Cash',
  BANK_TRANSFER = 'BankTransfer',
}

/**
 * DTO for Admin to add income directly to member savings
 * No proof image required - admin creates transaction directly
 */
export class AdminCreateIncomeDto {
  @IsUUID()
  @IsNotEmpty()
  userId: string;

  @IsNumber()
  @IsNotEmpty()
  nominal: number;

  @IsString()
  @IsOptional()
  description?: string;

  @IsIn(['Cash', 'QRIS', 'BankTransfer', 'Bank Transfer'])
  @IsNotEmpty()
  paymentMethod: string;

  @IsDateString()
  @IsOptional()
  transactionDate?: string;
}

/**
 * DTO for Admin to add withdrawal directly for member
 */
export class AdminCreateWithdrawalDto {
  @IsUUID()
  @IsNotEmpty()
  userId: string;

  @IsNumber()
  @IsNotEmpty()
  nominal: number;

  @IsString()
  @IsNotEmpty()
  reason: string;

  @IsEnum(SavingType)
  @IsNotEmpty()
  savingType: SavingType;

  @IsIn(['Cash', 'BankTransfer', 'Bank Transfer'])
  @IsOptional()
  paymentMethod?: string;

  @IsDateString()
  @IsOptional()
  transactionDate?: string;
}

/** Largest value a Decimal(15,2) column can hold. */
const MAX_SAVINGS_AMOUNT = 9999999999999.99;

const TARGET_BALANCE_NUMBER_OPTIONS = {
  allowNaN: false,
  allowInfinity: false,
  maxDecimalPlaces: 2,
};

const EXPECTED_BALANCE_NUMBER_OPTIONS = {
  allowNaN: false,
  allowInfinity: false,
};

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/**
 * DTO for Admin to correct a member's savings balances.
 *
 * `pokok` / `wajib` / `sukarela` are the NEW target balances. The
 * `expected*` values are the balances the admin saw
 * (GET /api/savings/:userId/breakdown -> breakdown) and are used to reject
 * the correction when the balances changed in the meantime. They may be
 * negative or carry floating point noise because they are derived values.
 */
export class AdminAdjustSavingsDto {
  @IsUUID()
  @IsNotEmpty()
  userId: string;

  @IsNumber(TARGET_BALANCE_NUMBER_OPTIONS, {
    message: 'Saldo pokok harus berupa angka dengan maksimal 2 desimal',
  })
  @Min(0, { message: 'Saldo pokok tidak boleh negatif' })
  @Max(MAX_SAVINGS_AMOUNT, { message: 'Saldo pokok terlalu besar' })
  pokok: number;

  @IsNumber(TARGET_BALANCE_NUMBER_OPTIONS, {
    message: 'Saldo wajib harus berupa angka dengan maksimal 2 desimal',
  })
  @Min(0, { message: 'Saldo wajib tidak boleh negatif' })
  @Max(MAX_SAVINGS_AMOUNT, { message: 'Saldo wajib terlalu besar' })
  wajib: number;

  @IsNumber(TARGET_BALANCE_NUMBER_OPTIONS, {
    message: 'Saldo sukarela harus berupa angka dengan maksimal 2 desimal',
  })
  @Min(0, { message: 'Saldo sukarela tidak boleh negatif' })
  @Max(MAX_SAVINGS_AMOUNT, { message: 'Saldo sukarela terlalu besar' })
  sukarela: number;

  @IsNumber(EXPECTED_BALANCE_NUMBER_OPTIONS)
  expectedPokok: number;

  @IsNumber(EXPECTED_BALANCE_NUMBER_OPTIONS)
  expectedWajib: number;

  @IsNumber(EXPECTED_BALANCE_NUMBER_OPTIONS)
  expectedSukarela: number;

  @Transform(trimString)
  @IsString({ message: 'Alasan koreksi wajib diisi' })
  @Length(5, 500, { message: 'Alasan koreksi harus 5-500 karakter' })
  reason: string;
}
