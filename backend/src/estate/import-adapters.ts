import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
export const IMPORT_CYCLE_MS = 48 * 60 * 60 * 1000;
export const importPlatforms = ['unknown', 'shopify', 'wordpress', 'custom'];
export type ImportResult = { data: Record<string, unknown> };
export interface ImportAdapter {
  key: string;
  platform: string;
  label: string;
  // A future adapter must honor AbortSignal, restrict redirects/DNS, respect
  // robots/Retry-After, limit responses and return staged data, not publish it.
  capture(input: {
    url: string;
    externalId: string;
    signal: AbortSignal;
    context?: Record<string, unknown>;
  }): Promise<ImportResult>;
}
export function importOrigin(value: unknown) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new BadRequestException('URL de corredora inválida.');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    isIP(url.hostname) ||
    !url.hostname.includes('.') ||
    /localhost|\.local$|\.internal$|mundobeat|marketplace_music/i.test(
      url.hostname,
    )
  )
    throw new BadRequestException(
      'Usa un dominio HTTPS público exclusivo de la corredora.',
    );
  return url.origin;
}
export function importItemUrl(value: unknown, origin: string) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new BadRequestException('URL de propiedad inválida.');
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.href.length > 1800
  )
    throw new BadRequestException(
      'La ficha debe pertenecer al dominio exacto de la fuente y no incluir fragmentos.',
    );
  return url.href;
}
export function firstImportSlot(id: string, now: Date) {
  const phase =
    createHash('sha256').update(id).digest().readUInt32BE(0) % IMPORT_CYCLE_MS;
  return new Date(now.getTime() + phase);
}
export function importRetry(failures: number, id: string) {
  const jitter =
    createHash('sha256')
      .update(id + ':' + failures)
      .digest()
      .readUInt16BE(0) % 60000;
  return (
    Math.min(6 * 3600000, 5 * 60000 * 2 ** Math.min(failures - 1, 8)) + jitter
  );
}
