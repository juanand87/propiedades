import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import * as https from 'node:https';
import { lookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import robotsParser from 'robots-parser';
import { allowImportDestination } from '../config/project-isolation';
const ORIGIN = 'https://lacasadejuana.cl';
const UA = 'PropiedadesImport/1.0';
export class ImportMissing extends Error {}
export class ImportBackoff extends Error {}
export class ImportPageEnd extends Error {}
export function publicImportIP(ip: string) {
  try {
    const p = ipaddr.process(ip);
    return p.range() === 'unicast';
  } catch {
    return false;
  }
}
@Injectable()
export class LcdjHttpService {
  constructor(private db: DataSource) {}
  private async slot(signal: AbortSignal) {
    for (;;) {
      signal.throwIfAborted();
      const wait = await this.db.transaction(async (tx) => {
        const [row] = await tx.query<
          {
            now: Date;
            next_request_at: Date | null;
            blocked_until: Date | null;
          }[]
        >(
          'SELECT *,UTC_TIMESTAMP() now FROM estate_import_http_gate WHERE id=1 FOR UPDATE',
        );
        if (!row) throw Error('Falta el SQL del adaptador.');
        const now = new Date(row.now).getTime();
        if (row.blocked_until && new Date(row.blocked_until).getTime() > now)
          throw new ImportBackoff('Fuente en pausa por límite remoto.');
        const delay = Math.max(
          0,
          new Date(row.next_request_at || 0).getTime() - now,
        );
        if (delay) return delay;
        const [source] = await tx.query<{ gap: number }[]>(
          'SELECT COALESCE(MAX(min_gap_seconds),30) gap FROM estate_import_sources WHERE origin=?',
          [ORIGIN],
        );
        await tx.query(
          'UPDATE estate_import_http_gate SET next_request_at=? WHERE id=1',
          [new Date(now + Math.max(10, Number(source.gap)) * 1000)],
        );
        return 0;
      });
      if (!wait) return;
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          reject(Error('Captura cancelada.'));
        };
        const timer = setTimeout(done, Math.min(wait, 1000));
        signal.addEventListener('abort', cancel, { once: true });
      });
    }
  }
  private async raw(path: string, signal: AbortSignal, max = 2 * 1024 * 1024) {
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN || url.username || url.password || url.hash)
      throw Error('Origen no permitido.');
    if (
      !(
        url.pathname === '/robots.txt' ||
        url.pathname.startsWith('/wp-json/wp/v2/') ||
        url.pathname.startsWith('/wp-content/uploads/')
      )
    )
      throw Error('Recurso no permitido.');
    await this.slot(signal);
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some((a) => !publicImportIP(a.address)))
      throw Error('Destino de red no permitido.');
    const address = addresses.find((a) => a.family === 4) || addresses[0];
    signal.throwIfAborted();
    const revoke = allowImportDestination(url.hostname, address.address);
    try {
      return await new Promise<{
        status: number;
        bytes: Buffer;
        type: string;
        pages?: number;
      }>((resolve, reject) => {
        const req = https.request(
          url,
          {
            method: 'GET',
            agent: false,
            signal,
            timeout: 15000,
            headers: {
              'User-Agent': UA,
              Accept: url.pathname.startsWith('/wp-content/')
                ? 'image/*'
                : 'application/json,text/plain;q=0.9',
            },
            lookup: (_host, options, cb) => {
              if ((options as { all?: boolean }).all)
                (
                  cb as unknown as (
                    error: null,
                    values: { address: string; family: number }[],
                  ) => void
                )(null, [address]);
              else cb(null, address.address, address.family);
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let n = 0;
            if (Number(res.headers['content-length']) > max) {
              req.destroy(Error('Respuesta demasiado grande.'));
              return;
            }
            res.on('data', (b: Buffer) => {
              n += b.length;
              if (n > max) req.destroy(Error('Respuesta demasiado grande.'));
              else chunks.push(b);
            });
            res.on('error', reject);
            res.on('end', () => {
              const status = res.statusCode || 0;
              if (status === 429 || status === 503 || status === 403) {
                const retry = String(res.headers['retry-after'] || '');
                const delay = /^\d+$/.test(retry)
                  ? Number(retry) * 1000
                  : Math.max(0, Date.parse(retry) - Date.now()) || 3600000;
                void this.db
                  .query(
                    'UPDATE estate_import_http_gate SET blocked_until=GREATEST(COALESCE(blocked_until,UTC_TIMESTAMP()),?) WHERE id=1',
                    [
                      new Date(
                        Date.now() +
                          Math.min(Math.max(delay, 60000), 7 * 86400000),
                      ),
                    ],
                  )
                  .then(
                    () =>
                      reject(
                        new ImportBackoff('La fuente solicitó una pausa.'),
                      ),
                    reject,
                  );
                return;
              }
              // Do not follow redirects to another host or into a login/private endpoint.
              if (status === 404 || status === 410) {
                reject(new ImportMissing('Ficha no encontrada.'));
                return;
              }
              if (status === 400) {
                try {
                  const error = JSON.parse(
                    Buffer.concat(chunks).toString('utf8'),
                  ) as { code?: string };
                  if (error?.code === 'rest_post_invalid_page_number') {
                    reject(new ImportPageEnd('Fin del listado.'));
                    return;
                  }
                } catch {
                  /* Not a recognized pagination response. */
                }
              }
              if (status !== 200) {
                reject(Error('Respuesta remota no válida.'));
                return;
              }
              resolve({
                status,
                bytes: Buffer.concat(chunks),
                type: String(res.headers['content-type'] || ''),
                pages: res.headers['x-wp-totalpages']
                  ? Number(res.headers['x-wp-totalpages'])
                  : undefined,
              });
            });
          },
        );
        req.on('timeout', () =>
          req.destroy(Error('Tiempo de respuesta agotado.')),
        );
        req.on('error', reject);
        req.end();
      });
    } finally {
      revoke();
    }
  }
  async get(path: string, signal: AbortSignal, max?: number) {
    const url = new URL(path, ORIGIN);
    if (url.origin !== ORIGIN) throw Error('Origen no permitido.');
    const [cache] = await this.db.query<{ body_json: string }[]>(
      "SELECT body_json FROM estate_import_http_cache WHERE cache_key='lcdj:robots' AND expires_at>UTC_TIMESTAMP()",
    );
    let text = cache?.body_json;
    if (!text) {
      try {
        text = (await this.raw('/robots.txt', signal, 128000)).bytes.toString(
          'utf8',
        );
      } catch {
        throw Error('No se pudo verificar robots de la fuente.');
      }
      await this.db.query(
        "INSERT INTO estate_import_http_cache(cache_key,body_json,expires_at) VALUES ('lcdj:robots',?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 6 HOUR)) ON DUPLICATE KEY UPDATE body_json=VALUES(body_json),expires_at=VALUES(expires_at)",
        [text],
      );
    }
    const rules = robotsParser(ORIGIN + '/robots.txt', text);
    if (rules.isAllowed(url.href, UA) !== true)
      throw Error('Robots no autoriza el recurso.');
    return this.raw(url.href, signal, max);
  }
  async json(path: string, signal: AbortSignal) {
    const response = await this.get(path, signal);
    if (!response.type.includes('json')) throw Error('Se esperaba JSON.');
    return JSON.parse(response.bytes.toString('utf8')) as unknown;
  }
  async page(path: string, signal: AbortSignal) {
    const response = await this.get(path, signal);
    if (!response.type.includes('json')) throw Error('Listado JSON inválido.');
    return {
      items: JSON.parse(response.bytes.toString('utf8')) as unknown,
      pages: response.pages,
    };
  }
  async cachedJson(path: string, signal: AbortSignal) {
    const key = 'lcdj:' + path;
    if (key.length > 180) return this.json(path, signal);
    const [r] = await this.db.query<{ body_json: string }[]>(
      'SELECT body_json FROM estate_import_http_cache WHERE cache_key=? AND expires_at>UTC_TIMESTAMP()',
      [key],
    );
    if (r) return JSON.parse(r.body_json) as unknown;
    const value = await this.json(path, signal);
    await this.db.query(
      'INSERT INTO estate_import_http_cache(cache_key,body_json,expires_at) VALUES (?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR)) ON DUPLICATE KEY UPDATE body_json=VALUES(body_json),expires_at=VALUES(expires_at)',
      [key, JSON.stringify(value)],
    );
    return value;
  }
}
