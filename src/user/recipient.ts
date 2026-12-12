import { BadRequestException } from '@nestjs/common';
import { normalizeName, normalizeNumber } from './account-fields';

export type RecipientTarget =
  | { kind: 'address'; branchName: string; accountNumber: string }
  | { kind: 'misskey'; username: string; host: string }
  | { kind: 'account' | 'kokoauth' | 'resonite'; id: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const walletId = /^[A-Za-z0-9_-]{1,128}$/;
const invalidControl =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cf}\p{Cs}]/u;

function account(id: string): RecipientTarget {
  if (!walletId.test(id))
    throw new BadRequestException('口座IDの形式を確認してください');
  return { kind: 'account', id };
}

export function parseRecipient(
  value: unknown,
  bankOrigin = process.env.APP_AUDIENCE,
): RecipientTarget {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    invalidControl.test(value)
  )
    throw new BadRequestException('送金先の形式を確認してください');
  const input = value.trim();
  if (!input) throw new BadRequestException('送金先を入力してください');
  if (/^https?:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new BadRequestException('受取リンクの形式を確認してください');
    }
    const origins = new Set(['https://zoubank.resonite.love']);
    if (bankOrigin) origins.add(new URL(bankOrigin).origin);
    if (
      !origins.has(url.origin) ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/send\/?$/.test(url.pathname)
    )
      throw new BadRequestException('🐘銀行の受取リンクを入力してください');
    const allowed = new Set([
      'account',
      'sendTo',
      'branchName',
      'accountNumber',
      'amount',
      'memo',
      'customTransactionId',
    ]);
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1)
        throw new BadRequestException(
          '宛先が重複しているか、受取リンクの形式が正しくありません',
        );
    }
    const fields = url.searchParams;
    const selectors =
      Number(fields.has('account')) +
      Number(fields.has('sendTo')) +
      Number(fields.has('branchName') || fields.has('accountNumber'));
    if (selectors !== 1)
      throw new BadRequestException(
        '受取リンクには送金先を1つ指定してください',
      );
    if (fields.has('account')) return account(fields.get('account')!);
    if (fields.has('sendTo'))
      return parseRecipient(fields.get('sendTo'), bankOrigin);
    return {
      kind: 'address',
      branchName: normalizeName(fields.get('branchName'), '支店名'),
      accountNumber: normalizeNumber(fields.get('accountNumber')),
    };
  }
  if (input.startsWith('account:')) return account(input.slice(8));
  if (/^koko_/i.test(input)) {
    const id = input.slice(5);
    if (!uuid.test(id))
      throw new BadRequestException('KokoAuth IDの形式を確認してください');
    return { kind: 'kokoauth', id: id.toLowerCase() };
  }
  const pair =
    input.match(/^(.+?)\s*[\/／]\s*([0-9０-９]{7})$/u) ??
    input.match(/^([^\r\n\t]+)[\r\n\t]+\s*([0-9０-９]{7})$/u);
  if (pair)
    return {
      kind: 'address',
      branchName: normalizeName(pair[1], '支店名'),
      accountNumber: normalizeNumber(pair[2]),
    };
  if (/^[0-9０-９]+$/.test(input))
    throw new BadRequestException(
      '口座番号だけでは指定できません。支店名とセットで入力してください',
    );
  if (uuid.test(input)) return { kind: 'kokoauth', id: input.toLowerCase() };
  const handle =
    /^@?([A-Za-z0-9_]{1,32})@([A-Za-z0-9.-]+(?::[0-9]{1,5})?)$/.exec(input);
  if (handle) {
    const host = handle[2].toLowerCase();
    let url: URL;
    try {
      url = new URL(`https://${host}`);
    } catch {
      throw new BadRequestException('Misskeyのアドレスを確認してください');
    }
    if (
      host.length > 259 ||
      host !== url.host ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/.test(
        host,
      )
    )
      throw new BadRequestException('Misskeyのアドレスを確認してください');
    return { kind: 'misskey', username: handle[1].toLowerCase(), host };
  }
  if (input.startsWith('U-')) {
    if (!walletId.test(input) || input.length <= 2)
      throw new BadRequestException('Resonite IDの形式を確認してください');
    return { kind: 'resonite', id: input };
  }
  if (walletId.test(input)) return account(input);
  throw new BadRequestException(
    '受取リンク、支店名 / 口座番号、口座ID、KokoAuth ID、Misskeyのアドレスを入力してください',
  );
}
