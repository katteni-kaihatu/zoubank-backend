import { BadRequestException } from '@nestjs/common';

export function normalizeName(value: unknown, label = '口座名義'): string {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) {
    throw new BadRequestException(`${label}に絵文字や制御文字は使えません`);
  }
  const name = value.normalize('NFC').trim();
  if (
    !name ||
    [...name].length > 40 ||
    !/^[\p{L}\p{N} \u3000._()（）ー・&'\-]+$/u.test(name)
  ) {
    throw new BadRequestException(
      `${label}は文字・数字・空白・一部の記号で1〜40文字にしてください`,
    );
  }
  return name;
}

export function normalizeNumber(value: unknown): string {
  if (typeof value !== 'string')
    throw new BadRequestException('口座番号は7桁の数字にしてください');
  const number = value.normalize('NFKC');
  if (!/^\d{7}$/.test(number))
    throw new BadRequestException('口座番号は7桁の数字にしてください');
  return number;
}

export function initialAccountName(value: string | null | undefined): string {
  try {
    return normalizeName(value);
  } catch {
    return 'メイン口座';
  }
}

export type AccountFields = {
  accountName?: string;
  branchName?: string;
  accountNumber?: string;
};
export function parseAccountFields(
  value: unknown,
  creating = false,
): AccountFields {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new BadRequestException('Invalid account fields');
  const input = value as Record<string, unknown>;
  if (!creating && 'accountNumber' in input)
    throw new BadRequestException('口座番号は作成後に変更できません');
  if (!creating && 'branchName' in input)
    throw new BadRequestException('支店名は作成後に変更できません');
  const keys = Object.keys(input);
  if (
    !keys.length ||
    keys.some(
      (key) => !['accountName', 'branchName', 'accountNumber'].includes(key),
    )
  )
    throw new BadRequestException('Invalid account fields');
  if (creating && (!('accountName' in input) || !('branchName' in input)))
    throw new BadRequestException('口座名義と支店名を入力してください');
  const fields: AccountFields = {};
  if ('accountName' in input)
    fields.accountName = normalizeName(input.accountName);
  if ('branchName' in input)
    fields.branchName = normalizeName(input.branchName, '支店名');
  if ('accountNumber' in input)
    fields.accountNumber = normalizeNumber(input.accountNumber);
  return fields;
}
