export function isTenCharacterReference(reference: string): boolean {
  return /^[A-Za-z0-9]{10}$/.test(reference);
}

export function selectsSmartTelebirr(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const { reference, suffix, phoneNumber } = input as {
    reference?: unknown;
    suffix?: unknown;
    phoneNumber?: unknown;
  };
  return typeof reference === 'string' && isTenCharacterReference(reference.trim()) && !suffix && !phoneNumber;
}
