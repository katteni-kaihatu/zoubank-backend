import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { SessionData } from 'express-session';

export function sessionActor(session: SessionData) {
  if (!session.user?.id) throw new UnauthorizedException();
  return session.user.id as string;
}

export function checkBankOrigin(origin?: string) {
  const expected = process.env.BANK_PUBLIC_ORIGIN ?? process.env.APP_AUDIENCE;
  if (!expected || origin !== new URL(expected).origin)
    throw new ForbiddenException('Invalid origin');
}

export function textField(
  value: unknown,
  limit: number,
  optional = false,
  multiline = false,
) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string') throw new BadRequestException('Invalid text');
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (
    (!optional && !text) ||
    Array.from(text).length > limit ||
    /[\p{Cc}\p{Cf}]/u.test(multiline ? text.replace(/[\n\t]/g, '') : text)
  )
    throw new BadRequestException('Invalid text');
  return text;
}

export function inputObject(value: unknown, allowed: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new BadRequestException('Invalid fields');
  return value as Record<string, unknown>;
}

export function positiveAmount(value: unknown) {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    !/^\d{1,35}(?:\.\d{1,30})?$/.test(String(value))
  )
    throw new BadRequestException('Invalid amount');
  const amount = new Prisma.Decimal(value);
  if (!amount.isFinite() || !amount.greaterThan(0))
    throw new BadRequestException('Invalid amount');
  return amount;
}
