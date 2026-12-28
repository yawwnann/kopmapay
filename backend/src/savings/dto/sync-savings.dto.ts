import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional } from 'class-validator';

/**
 * Read the raw (pre-conversion) value so the string "false" is not turned
 * into `true` by implicit conversion. Anything that is not a boolean or
 * "true"/"false" is passed through and rejected by @IsBoolean.
 */
const toBooleanLike = ({ obj, key }: { obj: unknown; key: string }): unknown => {
  const raw =
    typeof obj === 'object' && obj !== null
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
};

export class SyncSavingsDto {
  /** Send background emails to every member whose total changed (default: true). */
  @IsOptional()
  @Transform(toBooleanLike)
  @IsBoolean()
  notifyMembers?: boolean;
}
