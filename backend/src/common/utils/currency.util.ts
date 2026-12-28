
export function roundToCents(amount: number): number {
  const rounded = Math.round(amount * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function formatAbsoluteRupiah(amount: number): string {
  return `Rp ${Math.abs(amount).toLocaleString('id-ID', {
    maximumFractionDigits: 2,
  })}`;
}

/** Format as Indonesian Rupiah, e.g. "Rp 150.000" or "-Rp 2.500,5". */
export function formatRupiah(amount: number): string {
  const rounded = roundToCents(amount);
  return `${rounded < 0 ? '-' : ''}${formatAbsoluteRupiah(rounded)}`;
}

/** Format a difference with an explicit sign, e.g. "+Rp 10.000", "-Rp 5.000", "Rp 0". */
export function formatSignedRupiah(amount: number): string {
  const rounded = roundToCents(amount);
  if (rounded === 0) {
    return formatAbsoluteRupiah(0);
  }
  return `${rounded > 0 ? '+' : '-'}${formatAbsoluteRupiah(rounded)}`;
}
