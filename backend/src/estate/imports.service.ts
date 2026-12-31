import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Actor, admin, text, uuid, choice } from './rules';
import {
  ImportAdapter,
  ImportResult,
  importOrigin,
  importItemUrl,
  importPlatforms,
  firstImportSlot,
  importRetry,
  IMPORT_CYCLE_MS,
} from './import-adapters';

type SourceRow = {
  id: string;
  name: string;
  origin: string;
  platform: string;
  adapter_override: string | null;
  status: string;
  approved_at: Date | null;
  next_request_at: Date | null;
  min_gap_seconds: number;
  revision: number;
};
type ItemRow = {
  id: string;
  source_id: string;
  external_id: string;
  url: string;
  status: string;
  failures: number;
  lease_token: string | null;
};
type RuntimeRow = {
  now: Date;
  lease_until: Date | null;
  next_start_at: Date | null;
  lease_token: string | null;
};
export type ImportInput = Record<string, unknown>;

@Injectable()
export class ImportsService implements OnModuleInit, OnModuleDestroy {
  // Platform implementations and explicit, reviewed source overrides share this registry.
  // No network adapter is enabled in this foundation delivery.
  readonly adapters = new Map<string, ImportAdapter>();
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopping = false;
  private abort?: AbortController;
  constructor(
    readonly db: DataSource,
    private config: ConfigService,
  ) {}
  get workerEnabled() {
    return this.config.get('IMPORTS_WORKER_ENABLED') === 'true';
  }
  onModuleInit() {
    if (this.workerEnabled) {
      this.timer = setInterval(
        () =>
          void this.tick().catch(() =>
            console.error(
              'Imports worker: operación no completada; revisar esquema y BD.',
            ),
          ),
        15000,
      );
      this.timer.unref();
    }
  }
  onModuleDestroy() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.abort?.abort();
  }
  private adapter(source: Pick<SourceRow, 'platform' | 'adapter_override'>) {
    const a = this.adapters.get(source.adapter_override || source.platform);
    return a?.platform === source.platform ? a : undefined;
  }
  async schema() {
    try {
      await this.db.query(
        'SELECT id,revision FROM estate_import_sources LIMIT 0',
      );
      await this.db.query(
        'SELECT id,lease_token,payload_json FROM estate_import_items LIMIT 0',
      );
      await this.db.query(
        'SELECT id,last_tick_at FROM estate_import_runtime LIMIT 0',
      );
      await this.db.query('SELECT id FROM estate_import_runs LIMIT 0');
    } catch {
      throw new ServiceUnavailableException(
        'Ejecuta database/IMPORTACIONES_PROPIEDADES.sql en propiedades para habilitar esta sección.',
      );
    }
  }
  async overview(u: Actor) {
    admin(u);
    await this.schema();
    const sources = await this.db.query<
      (SourceRow & {
        total: number;
        due: number;
        leased: number;
        next_check_at: Date | null;
        last_success_at: Date | null;
      })[]
    >(
      `SELECT s.*,COUNT(i.id) total,SUM(i.status='queued' AND i.next_check_at<=UTC_TIMESTAMP()) due,SUM(i.status='leased') leased,MIN(CASE WHEN i.status='queued' THEN i.next_check_at ELSE NULL END) next_check_at,MAX(i.last_success_at) last_success_at FROM estate_import_sources s LEFT JOIN estate_import_items i ON i.source_id=s.id GROUP BY s.id ORDER BY s.name`,
    );
    const [runtime] = await this.db.query<Record<string, unknown>[]>(
      'SELECT last_tick_at,lease_until,next_start_at FROM estate_import_runtime WHERE id=1',
    );
    return {
      worker_enabled: this.workerEnabled,
      cycle_hours: 48,
      global_concurrency: 1,
      global_gap_seconds: 10,
      runtime,
      sources: sources.map((s) => ({
        ...s,
        adapter_ready: !!this.adapter(s),
        capacity_48h: Math.floor(172800 / s.min_gap_seconds),
      })),
      platforms: importPlatforms.map((key) => ({
        key,
        label: {
          unknown: 'Por analizar',
          shopify: 'Shopify',
          wordpress: 'WordPress',
          custom: 'A medida',
        }[key],
        ready: !!this.adapters.get(key),
      })),
      adapters: [...this.adapters.values()].map((a) => ({
        key: a.key,
        platform: a.platform,
        label: a.label,
      })),
    };
  }
  async saveSource(u: Actor, b: ImportInput, id?: string) {
    admin(u);
    await this.schema();
    const name = text(b.name, 160);
    if (!name)
      throw new BadRequestException('Falta el nombre de la corredora.');
    const origin = importOrigin(b.origin),
      platform = choice(b.platform, importPlatforms, 'unknown');
    const gap = Number(b.min_gap_seconds ?? 30);
    if (!Number.isInteger(gap) || gap < 10 || gap > 3600)
      throw new BadRequestException(
        'La pausa por corredora debe estar entre 10 y 3600 segundos.',
      );
    const override = text(b.adapter_override, 80) || null;
    if (override && !/^[a-z0-9_-]+$/.test(override))
      throw new BadRequestException('Adaptador específico inválido.');
    const status = choice(b.status, ['pending', 'paused', 'active'], 'pending');
    if (
      status === 'active' &&
      (!this.adapter({ platform, adapter_override: override }) ||
        b.reviewed !== true)
    )
      throw new BadRequestException(
        'Primero se debe implementar el adaptador y confirmar la revisión de acceso de esta corredora.',
      );
    const sourceId = id ? uuid(id) : randomUUID();
    try {
      await this.db.transaction(async (tx) => {
        if (id) {
          const [old] = await tx.query<SourceRow[]>(
            'SELECT * FROM estate_import_sources WHERE id=? FOR UPDATE',
            [sourceId],
          );
          if (!old) throw new NotFoundException();
          if (Number(b.revision) !== old.revision)
            throw new ConflictException(
              'La fuente cambió. Recarga antes de guardar.',
            );
          if (old.origin !== origin)
            throw new BadRequestException(
              'El dominio de una fuente existente no se cambia; crea otra fuente.',
            );
          await tx.query(
            `UPDATE estate_import_sources SET name=?,platform=?,adapter_override=?,status=?,min_gap_seconds=?,notes=?,approved_at=IF(?='active',UTC_TIMESTAMP(),NULL),revision=revision+1,updated_at=UTC_TIMESTAMP() WHERE id=?`,
            [
              name,
              platform,
              override,
              status,
              gap,
              text(b.notes, 6000),
              status,
              sourceId,
            ],
          );
        } else
          await tx.query(
            `INSERT INTO estate_import_sources(id,name,origin,platform,adapter_override,status,min_gap_seconds,notes,approved_at) VALUES (?,?,?,?,?,?,?,?,IF(?='active',UTC_TIMESTAMP(),NULL))`,
            [
              sourceId,
              name,
              origin,
              platform,
              override,
              status,
              gap,
              text(b.notes, 6000),
              status,
            ],
          );
      });
    } catch (e: unknown) {
      if (
        e &&
        typeof e === 'object' &&
        'code' in e &&
        e.code === 'ER_DUP_ENTRY'
      )
        throw new ConflictException('Ese dominio ya está registrado.');
      throw e;
    }
    return { id: sourceId };
  }
  async addItem(u: Actor, sourceId: string, b: ImportInput) {
    admin(u);
    await this.schema();
    return this.db.transaction(async (tx) => {
      const [source] = await tx.query<SourceRow[]>(
        'SELECT * FROM estate_import_sources WHERE id=? FOR UPDATE',
        [uuid(sourceId)],
      );
      if (!source) throw new NotFoundException();
      const externalId = text(b.external_id, 180);
      if (!externalId)
        throw new BadRequestException(
          'Falta el identificador externo de la propiedad.',
        );
      const url = importItemUrl(b.url, source.origin);
      const [existing] = await tx.query<ItemRow[]>(
        'SELECT status FROM estate_import_items WHERE source_id=? AND external_id=? FOR UPDATE',
        [sourceId, externalId],
      );
      if (existing?.status === 'leased')
        throw new ConflictException(
          'La ficha tiene una revisión en curso. Espera a que termine antes de cambiar su URL.',
        );
      const id = randomUUID();
      const [{ now }] = await tx.query<{ now: Date }[]>(
        'SELECT UTC_TIMESTAMP() now',
      );
      await tx.query(
        `INSERT INTO estate_import_items(id,source_id,external_id,url,next_check_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE url=VALUES(url)`,
        [
          id,
          sourceId,
          externalId,
          url,
          firstImportSlot(sourceId + ':' + externalId, new Date(now)),
        ],
      );
      return { queued: true };
    });
  }
  async details(u: Actor, id: string, page = 1) {
    admin(u);
    await this.schema();
    const sourceId = uuid(id);
    const p = Math.max(1, Math.min(100000, Number(page) || 1));
    if (!Number.isInteger(p)) throw new BadRequestException('Página inválida.');
    const [count] = await this.db.query<{ total: number }[]>(
      'SELECT COUNT(*) total FROM estate_import_items WHERE source_id=?',
      [sourceId],
    );
    const items = await this.db.query<Record<string, unknown>[]>(
      `SELECT id,external_id,url,status,next_check_at,last_attempt_at,last_success_at,failures,last_error FROM estate_import_items WHERE source_id=? ORDER BY next_check_at,id LIMIT 30 OFFSET ?`,
      [sourceId, (p - 1) * 30],
    );
    const runs = await this.db.query<Record<string, unknown>[]>(
      'SELECT * FROM estate_import_runs WHERE source_id=? ORDER BY finished_at DESC LIMIT 30',
      [sourceId],
    );
    return { items, runs, total: Number(count.total), page: p };
  }
  async itemStatus(u: Actor, id: string, b: ImportInput) {
    admin(u);
    await this.schema();
    const status = choice(b.status, ['paused', 'queued']);
    await this.db.transaction(async (tx) => {
      const [i] = await tx.query<ItemRow[]>(
        'SELECT * FROM estate_import_items WHERE id=? FOR UPDATE',
        [uuid(id)],
      );
      if (!i) throw new NotFoundException();
      if (i.status === 'leased')
        throw new ConflictException(
          'Hay una revisión en curso; pausa la fuente o espera a que termine.',
        );
      await tx.query('UPDATE estate_import_items SET status=? WHERE id=?', [
        status,
        id,
      ]);
    });
    return { success: true };
  }
  // Global DB slot + per-source gap serialize workers across replicas. Expired
  // claims are recovered; a token fences late results from another worker.
  async claim() {
    return this.db.transaction(async (tx) => {
      const [rt] = await tx.query<RuntimeRow[]>(
        'SELECT *,UTC_TIMESTAMP() now FROM estate_import_runtime WHERE id=1 FOR UPDATE',
      );
      if (!rt)
        throw new ServiceUnavailableException('Falta el SQL de importaciones.');
      const now = new Date(rt.now);
      await tx.query(
        'UPDATE estate_import_runtime SET last_tick_at=? WHERE id=1',
        [now],
      );
      if (rt.lease_until && new Date(rt.lease_until) > now) return null;
      if (rt.next_start_at && new Date(rt.next_start_at) > now) return null;
      const platforms = [...this.adapters.keys()];
      if (!platforms.length) return null;
      // List eligible sources first; never consume jobs for an unavailable adapter.
      const sources = await tx.query<SourceRow[]>(
        "SELECT * FROM estate_import_sources WHERE status='active' AND approved_at IS NOT NULL AND (next_request_at IS NULL OR next_request_at<=?) ORDER BY id",
        [now],
      );
      const eligible = sources
        .filter((s) => !!this.adapter(s))
        .map((s) => s.id);
      if (!eligible.length) return null;
      const rows = await tx.query<ItemRow[]>(
        `SELECT i.* FROM estate_import_items i WHERE i.source_id IN (?) AND ((i.status='queued' AND i.next_check_at<=?) OR (i.status='leased' AND i.lease_until<=?)) ORDER BY i.next_check_at,i.id LIMIT 1 FOR UPDATE`,
        [eligible, now, now],
      );
      const item = rows[0];
      if (!item) return null;
      // Lock source as well so a pause/update commits before a new claim proceeds.
      const [source] = await tx.query<SourceRow[]>(
        'SELECT * FROM estate_import_sources WHERE id=? FOR UPDATE',
        [item.source_id],
      );
      if (
        source.status !== 'active' ||
        !source.approved_at ||
        !this.adapter(source)
      )
        return null;
      if (source.next_request_at && new Date(source.next_request_at) > now)
        return null;
      const token = randomUUID(),
        until = new Date(now.getTime() + 120000);
      await tx.query(
        "UPDATE estate_import_items SET status='leased',lease_token=?,lease_until=?,last_attempt_at=? WHERE id=?",
        [token, until, now, item.id],
      );
      await tx.query(
        'UPDATE estate_import_runtime SET item_id=?,lease_token=?,lease_until=? WHERE id=1',
        [item.id, token, until],
      );
      await tx.query(
        'UPDATE estate_import_sources SET next_request_at=? WHERE id=?',
        [new Date(now.getTime() + source.min_gap_seconds * 1000), source.id],
      );
      return { item, source, token, started: now };
    });
  }
  async tick() {
    if (this.busy || this.stopping || !this.workerEnabled) return;
    this.busy = true;
    try {
      const job = await this.claim();
      if (!job) return;
      const adapter = this.adapter(job.source)!;
      this.abort = new AbortController();
      const abort = this.abort;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let result: ImportResult | undefined;
      let error = false;
      try {
        result = await Promise.race([
          adapter.capture({
            url: job.item.url,
            externalId: job.item.external_id,
            signal: abort.signal,
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              abort.abort();
              reject(Error('timeout'));
            }, 30000);
          }),
        ]);
        if (
          !result?.data ||
          Array.isArray(result.data) ||
          typeof result.data !== 'object' ||
          Buffer.byteLength(JSON.stringify(result.data)) > 256000
        )
          throw Error('Invalid result');
      } catch {
        error = true;
      } finally {
        if (timeout) clearTimeout(timeout);
        this.abort = undefined;
      }
      await this.db.transaction(async (tx) => {
        const [rt] = await tx.query<RuntimeRow[]>(
          'SELECT *,UTC_TIMESTAMP() now FROM estate_import_runtime WHERE id=1 FOR UPDATE',
        );
        if (rt.lease_token !== job.token) return;
        const [source] = await tx.query<SourceRow[]>(
          'SELECT * FROM estate_import_sources WHERE id=? FOR UPDATE',
          [job.source.id],
        );
        const [item] = await tx.query<ItemRow[]>(
          'SELECT * FROM estate_import_items WHERE id=? FOR UPDATE',
          [job.item.id],
        );
        if (item.lease_token !== job.token) return;
        const now = new Date(rt.now),
          discarded =
            this.stopping ||
            source.status !== 'active' ||
            source.revision !== job.source.revision;
        const failed = error || discarded;
        const failures = Number(item.failures) + (error ? 1 : 0);
        const next = new Date(
          now.getTime() +
            (failed
              ? importRetry(Math.max(1, failures), item.id)
              : IMPORT_CYCLE_MS),
        );
        await tx.query(
          `UPDATE estate_import_items SET status='queued',lease_token=NULL,lease_until=NULL,next_check_at=?,failures=?,last_error=?,last_success_at=IF(?,last_success_at,?),payload_json=IF(?,payload_json,?) WHERE id=? AND lease_token=?`,
          [
            next,
            failed ? failures : 0,
            failed
              ? discarded
                ? 'Fuente pausada o modificada durante la revisión.'
                : 'Revisión fallida; reintento con espera progresiva.'
              : null,
            failed,
            now,
            failed,
            failed ? null : JSON.stringify(result?.data),
            item.id,
            job.token,
          ],
        );
        await tx.query(
          'UPDATE estate_import_runtime SET item_id=NULL,lease_token=NULL,lease_until=NULL,next_start_at=? WHERE id=1',
          [new Date(now.getTime() + 10000)],
        );
        await tx.query(
          'INSERT INTO estate_import_runs(id,source_id,item_id,started_at,finished_at,outcome,message) VALUES (?,?,?,?,?,?,?)',
          [
            randomUUID(),
            source.id,
            item.id,
            job.started,
            now,
            discarded ? 'discarded' : error ? 'error' : 'success',
            failed
              ? 'No se modificó el catálogo publicado.'
              : 'Captura guardada como datos pendientes de revisión.',
          ],
        );
      });
    } finally {
      this.busy = false;
    }
  }
}
