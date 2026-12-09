import crypto from 'crypto';
import { query, queryOne } from '../db/connection';

export interface PhoneConfig {
  numberLength: number;
  minNumberLength: number;
  maxNumberLength: number;
  allowUserChoice: boolean;
  assignmentMode: 'user_choice' | 'fixed_random' | 'sequential';
  areaCodeEnabled: boolean;
  allowedAreaCodes: string[];
  defaultAreaCode?: string;
}

export const RESERVED_NUMBERS = [
  '0', '00', '000', '099', '111', '119', '300', '411', '567', '611', '711',
  '911', '999', '112', '9911', '069', '072', '073', '078', '079',
  '1', '2', '3', '4', '5', '6', '7', '8', '9'
];

export const RESERVED_PREFIXES = ['0'];

export function isReservedNumberOrPrefix(numberStr: string): boolean {
  if (!numberStr) return true;
  const clean = numberStr.trim();
  if (!/^\d+$/.test(clean)) return true;
  if (RESERVED_NUMBERS.includes(clean)) return true;
  for (const pfx of RESERVED_PREFIXES) {
    if (clean.startsWith(pfx)) return true;
  }
  if (
    clean.startsWith('111') ||
    clean.startsWith('112') ||
    clean.startsWith('119') ||
    clean.startsWith('300') ||
    clean.startsWith('411') ||
    clean.startsWith('567') ||
    clean.startsWith('711') ||
    clean.startsWith('911') ||
    clean.startsWith('999')
  ) {
    return true;
  }
  return false;
}

export async function getPhoneConfig(): Promise<PhoneConfig> {
  const rows = await query<{ key: string; value: string }>(
    `SELECT key, value FROM system_settings WHERE key IN (
      'phone_number_length',
      'phone_number_min_length',
      'phone_number_max_length',
      'allow_user_number_choice',
      'number_assignment_mode',
      'area_code_enabled',
      'area_codes_list',
      'default_area_code'
    )`
  );

  const map: Record<string, string> = {};
  rows.forEach((r) => {
    map[r.key] = r.value;
  });

  const baseLen = parseInt(map['phone_number_length'] || '4', 10);
  const minLen = Math.max(2, parseInt(map['phone_number_min_length'] || String(baseLen), 10) || 4);
  const maxLen = Math.max(minLen, parseInt(map['phone_number_max_length'] || String(minLen), 10) || minLen);
  const assignmentMode =
    (map['number_assignment_mode'] as any) ||
    (map['allow_user_number_choice'] === 'false' ? 'sequential' : 'user_choice');
  const allowUserChoice = assignmentMode === 'user_choice';

  const areaCodeEnabled = map['area_code_enabled'] === 'true';
  const rawAreaCodes = map['area_codes_list'] || '555,212,312,415,800';
  const allowedAreaCodes = rawAreaCodes.split(',').map((s) => s.trim()).filter(Boolean);
  const defaultAreaCode = map['default_area_code'] || (allowedAreaCodes.length > 0 ? allowedAreaCodes[0] : undefined);

  return {
    numberLength: minLen,
    minNumberLength: minLen,
    maxNumberLength: maxLen,
    allowUserChoice,
    assignmentMode,
    areaCodeEnabled,
    allowedAreaCodes,
    defaultAreaCode
  };
}

export function validateChosenNumber(numberStr: string, config: PhoneConfig): { valid: boolean; error?: string } {
  if (!numberStr) return { valid: false, error: 'Phone number is required' };
  const clean = numberStr.trim();
  if (!/^\d+$/.test(clean)) {
    return { valid: false, error: 'Phone number must contain only numeric digits (0-9)' };
  }
  if (clean.length < config.minNumberLength || clean.length > config.maxNumberLength) {
    if (config.minNumberLength === config.maxNumberLength) {
      return { valid: false, error: `Phone number must be exactly ${config.minNumberLength} digits` };
    }
    return { valid: false, error: `Phone number must be between ${config.minNumberLength} and ${config.maxNumberLength} digits` };
  }
  if (clean.startsWith('0')) {
    return { valid: false, error: 'Phone numbers cannot start with 0 (reserved for operator & feature codes)' };
  }
  if (isReservedNumberOrPrefix(clean)) {
    return { valid: false, error: `Number ${clean} or its prefix is reserved for telephony or emergency services` };
  }
  return { valid: true };
}

export async function isNumberAvailable(phoneNumber: string, areaCode?: string | null): Promise<boolean> {
  if (isReservedNumberOrPrefix(phoneNumber)) {
    return false;
  }

  let row;
  if (areaCode !== undefined && areaCode !== null && String(areaCode).trim() !== '') {
    row = await queryOne<{ count: number }>(
      "SELECT COUNT(*) as count FROM users WHERE phone_number = ? AND COALESCE(area_code, '') = ?",
      [phoneNumber, String(areaCode).trim()]
    );
  } else {
    row = await queryOne<{ count: number }>(
      "SELECT COUNT(*) as count FROM users WHERE phone_number = ? AND (area_code IS NULL OR area_code = '')",
      [phoneNumber]
    );
  }
  return (row?.count || 0) === 0;
}

/**
 * Generates a cryptographically random non-zero-leading numeric string of the exact length
 * without exceeding Node's 48-bit crypto.randomInt range (safe for up to 15+ digits).
 */
export function generateRandomDigits(length: number): string {
  const cleanLen = Math.max(1, Math.min(32, Math.floor(length)));
  let out = String(crypto.randomInt(1, 10));
  for (let i = 1; i < cleanLen; i++) {
    out += String(crypto.randomInt(0, 10));
  }
  return out;
}

/**
 * Resolves a dialed extension string against composite (area_code, phone_number) uniqueness:
 * 1. Exact full composite match (area_code || phone_number)
 * 2. Caller's own area code + local phone_number
 * 3. Unscoped (NULL / '') phone_number
 * 4. Unique global fallback if only one user holds that local phone_number
 */
export async function resolveUserByDialedNumber(
  rawDialed: string,
  callerAreaCode?: string | null
): Promise<{ user: any | null; ambiguous: boolean }> {
  const clean = String(rawDialed || '')
    .trim()
    .replace(/[\s\-()]+/g, '');
  if (!clean || !/^\d+$/.test(clean)) {
    return { user: null, ambiguous: false };
  }

  // 1. Exact composite area_code + phone_number match
  const exactComposite = await queryOne<any>(
    "SELECT * FROM users WHERE area_code IS NOT NULL AND area_code != '' AND (area_code || phone_number) = ? LIMIT 1",
    [clean]
  );
  if (exactComposite) {
    return { user: exactComposite, ambiguous: false };
  }

  // 2. Local match within the caller's own area code
  const cleanArea = callerAreaCode ? String(callerAreaCode).trim() : '';
  if (cleanArea) {
    const sameArea = await queryOne<any>(
      "SELECT * FROM users WHERE phone_number = ? AND COALESCE(area_code, '') = ? LIMIT 1",
      [clean, cleanArea]
    );
    if (sameArea) {
      return { user: sameArea, ambiguous: false };
    }
  }

  // 3. No-area-code match
  const unscoped = await queryOne<any>(
    "SELECT * FROM users WHERE phone_number = ? AND (area_code IS NULL OR area_code = '') LIMIT 1",
    [clean]
  );
  if (unscoped) {
    return { user: unscoped, ambiguous: false };
  }

  // 4. Unambiguous single-match fallback across area codes
  const candidates = await query<any>('SELECT * FROM users WHERE phone_number = ? LIMIT 2', [clean]);
  if (candidates.length === 1) {
    return { user: candidates[0], ambiguous: false };
  }
  if (candidates.length > 1) {
    return { user: null, ambiguous: true };
  }

  return { user: null, ambiguous: false };
}

export async function generateAvailableNumber(
  config: PhoneConfig,
  preferredAreaCode?: string | null
): Promise<{ phoneNumber: string; areaCode?: string }> {
  const targetAreaCode = config.areaCodeEnabled
    ? (preferredAreaCode || config.defaultAreaCode || '').trim() || undefined
    : undefined;

  const minLen = Math.max(2, config.minNumberLength || 4);
  const maxLen = Math.max(minLen, config.maxNumberLength || minLen);
  const isFixedLength = minLen === maxLen;

  // Fetch all occupied numbers in this scope in one query (avoids O(10^n) SQL round-trips)
  const existingRows = targetAreaCode
    ? await query<{ phone_number: string }>(
        "SELECT phone_number FROM users WHERE COALESCE(area_code, '') = ?",
        [targetAreaCode]
      )
    : await query<{ phone_number: string }>(
        "SELECT phone_number FROM users WHERE area_code IS NULL OR area_code = ''"
      );
  const occupied = new Set(existingRows.map((r) => String(r.phone_number || '').trim()));

  // Mode 1: Fixed Random (when min === max), BigInt/digit-safe up to 15+ digits
  if (config.assignmentMode === 'fixed_random' && isFixedLength) {
    for (let attempts = 0; attempts < 500; attempts++) {
      const candidate = generateRandomDigits(minLen);
      if (!isReservedNumberOrPrefix(candidate) && !occupied.has(candidate)) {
        return { phoneNumber: candidate, areaCode: targetAreaCode };
      }
    }
  }

  // Mode 2: Sequential Allocation (BigInt-safe for 2–15 digit dial plans)
  const minStart = 10n ** BigInt(minLen - 1);
  const maxEnd = 10n ** BigInt(maxLen) - 1n;
  const maxSeqChecks = 50000;
  let checked = 0;

  for (let candidateNum = minStart; candidateNum <= maxEnd && checked < maxSeqChecks; candidateNum++) {
    const candidate = candidateNum.toString();
    checked++;
    if (!isReservedNumberOrPrefix(candidate) && !occupied.has(candidate)) {
      return { phoneNumber: candidate, areaCode: targetAreaCode };
    }
  }

  // Fallback random within length bounds if sequential window was exhausted
  for (let attempts = 0; attempts < 500; attempts++) {
    const candidate = generateRandomDigits(minLen);
    if (!isReservedNumberOrPrefix(candidate) && !occupied.has(candidate)) {
      return { phoneNumber: candidate, areaCode: targetAreaCode };
    }
  }

  const fallback = '2' + generateRandomDigits(Math.max(1, minLen - 1));
  return { phoneNumber: fallback, areaCode: targetAreaCode };
}
