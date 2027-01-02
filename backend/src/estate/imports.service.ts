import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Actor, admin, text, uuid, choice } from './rules';
import {
  LcdjAdapter,
  LCDJ_ORIGIN,
  LCDJ_DISCOVERY_VERSION,
  record,
  LcdjProperty,
} from './lcdj-adapter';
import { LcdjPublisher, PreparedLcdj } from './lcdj-publisher.service';
import { lcdjSchema } from './lcdj-schema';
import { importCoreSchema } from './import-core-schema';
import { processorSchema } from './import-processor';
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
  payload_json?: string;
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
  // Only reviewed, source-scoped adapters are registered here.
  readonly adapters = new Map<string, ImportAdapter>();
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopping = false;
  private abort?: AbortController;
  private processorOverride: boolean | null = null;
  private processorRevision = 0;
  constructor(
    readonly db: DataSource,
    private config: ConfigService,
    @Optional() private lcdj?: LcdjAdapter,
    @Optional() private publisher?: LcdjPublisher,
  ) {
    if (lcdj) this.adapters.set(lcdj.key, lcdj);
  }
  private async syncReady() {
    const [r] = await this.db.query<{ n: number }[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('estate_import_sync_items','estate_import_sync_sources','estate_import_http_gate','estate_import_http_cache')",
    );
    return Number(r.n) === 4;
  }
  get workerEnabled() {
    return (
      this.processorOverride ??
      this.config.get('IMPORTS_WORKER_ENABLED') === 'true'
    );
  }
  private async refreshProcessor() {
    const [present] = await this.db.query<{ n: number }[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_import_processor'",
    );
    if (!Number(present.n)) {
      this.processorOverride = null;
      this.processorRevision = 0;
      return;
    }
    const [state] = await this.db.query<
      { enabled: number | null; revision: number }[]
    >('SELECT enabled,revision FROM estate_import_processor WHERE id=1');
    this.processorOverride =
      state?.enabled == null ? null : !!Number(state.enabled);
    this.processorRevision = Number(state?.revision || 0);
  }
  async setProcessor(u: Actor, b: ImportInput) {
    admin(u);
    await this.schema();
    if (typeof b.enabled !== 'boolean')
      throw new BadRequestException(
        'Indica si quieres encender o apagar el procesador.',
      );
    for (const sql of processorSchema) await this.db.query(sql);
    await this.db.transaction(async (tx) => {
      const [state] = await tx.query<{ revision: number }[]>(
        'SELECT revision FROM estate_import_processor WHERE id=1 FOR UPDATE',
      );
      if (Number(b.revision) !== state.revision)
        throw new ConflictException(
          'El procesador cambió. Recarga su estado antes de guardar.',
        );
      await tx.query(
        'UPDATE estate_import_processor SET enabled=?,revision=revision+1,updated_at=UTC_TIMESTAMP() WHERE id=1',
        [b.enabled ? 1 : 0],
      );
    });
    await this.refreshProcessor();
    return {
      worker_enabled: this.workerEnabled,
      processor_revision: this.processorRevision,
    };
  }
  async installLcdj(u: Actor) {
    admin(u);
    const [db] = await this.db.query<{ name: string }[]>(
      'SELECT DATABASE() name',
    );
    if (db.name !== 'propiedades')
      throw new BadRequestException('BD de otro proyecto.');
    for (const sql of [...importCoreSchema, ...lcdjSchema, ...processorSchema])
      await this.db.query(sql);
    return { installed: true, automatic_schedule_changed: false };
  }
  async lcdjStatus(u: Actor) {
    admin(u);
    await this.refreshProcessor();
    const installed = await this.syncReady();
    return {
      adapter: 'lcdj-wordpress-v1',
      property_mapping_version: 3,
      installed,
      worker_enabled: this.workerEnabled,
      source: installed
        ? (
            await this.db.query<{ schedule_enabled: number }[]>(
              'SELECT ss.schedule_enabled FROM estate_import_sync_sources ss JOIN estate_import_sources s ON s.id=ss.source_id WHERE s.origin=?',
              [LCDJ_ORIGIN],
            )
          )[0] || null
        : null,
    };
  }
  onModuleInit() {
    if (this.workerEnabled || this.lcdj) {
      this.timer = setInterval(
        () =>
          void this.refreshProcessor()
            .then(() => this.tick())
            .catch(() =>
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
    await this.refreshProcessor();
    const sync_ready = await this.syncReady();
    const sources = await this.db.query<
      (SourceRow & {
        total: number;
        due: number;
        leased: number;
        next_check_at: Date | null;
        last_success_at: Date | null;
        properties_registered: number;
        properties_imported: number;
        properties_published: number;
        discovery_tasks: number;
      })[]
    >(
      `SELECT s.*,COUNT(i.id) total,COALESCE(SUM(i.external_id NOT LIKE 'discover:%'),0) properties_registered,COALESCE(SUM(i.external_id LIKE 'discover:%'),0) discovery_tasks,${sync_ready ? 'COUNT(si.property_id)' : '0'} properties_imported,${sync_ready ? "COALESCE(SUM(p.publication_status='published'),0)" : '0'} properties_published,SUM(i.status='queued' AND i.next_check_at<=UTC_TIMESTAMP()) due,SUM(i.status='leased') leased,MIN(CASE WHEN i.status='queued' THEN i.next_check_at ELSE NULL END) next_check_at,MAX(i.last_success_at) last_success_at FROM estate_import_sources s LEFT JOIN estate_import_items i ON i.source_id=s.id ${sync_ready ? 'LEFT JOIN estate_import_sync_items si ON si.item_id=i.id LEFT JOIN properties p ON p.id=si.property_id' : ''} GROUP BY s.id ORDER BY s.name`,
    );
    const [runtime] = await this.db.query<Record<string, unknown>[]>(
      'SELECT last_tick_at,lease_until,next_start_at FROM estate_import_runtime WHERE id=1',
    );
    const schedules = sync_ready
      ? await this.db.query<{ source_id: string; schedule_enabled: number }[]>(
          'SELECT * FROM estate_import_sync_sources',
        )
      : [];
    const discoveries = await this.db.query<
      {
        source_id: string;
        external_id: string;
        status: string;
        last_success_at: Date | null;
        next_check_at: Date;
        last_error: string | null;
        payload_json: string | null;
      }[]
    >(
      "SELECT source_id,external_id,status,last_success_at,next_check_at,last_error,payload_json FROM estate_import_items WHERE external_id IN ('discover:sale','discover:rent')",
    );
    const discoveryProgress = discoveries.map((d) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = record(JSON.parse(d.payload_json || '{}'));
      } catch {
        /* Legacy/empty state has no measurable progress. */
      }
      const current = payload.scan_version === LCDJ_DISCOVERY_VERSION;
      return {
        source_id: d.source_id,
        operation: d.external_id === 'discover:sale' ? 'sale' : 'rent',
        status: d.status,
        last_success_at: d.last_success_at,
        next_check_at: d.next_check_at,
        last_error: d.last_error,
        order: current ? 'newest' : 'pending_restart',
        pages_reviewed: current ? Number(payload.pages_reviewed) || 0 : 0,
        total_pages:
          current && payload.total_pages != null
            ? Number(payload.total_pages)
            : null,
        properties_seen: current ? Number(payload.properties_seen) || 0 : 0,
        properties_found: current ? Number(payload.properties_found) || 0 : 0,
        complete: current && payload.complete === true,
        cycle_started: current ? payload.cycle_started : null,
      };
    });
    return {
      sync_ready,
      worker_enabled: this.workerEnabled,
      processor_revision: this.processorRevision,
      processor_setting:
        this.processorOverride === null ? 'environment' : 'panel',
      cycle_hours: 48,
      global_concurrency: 1,
      global_gap_seconds: 10,
      runtime,
      sources: sources.map((s) => ({
        ...s,
        discovery_progress: discoveryProgress.filter(
          (d) => d.source_id === s.id,
        ),
        schedule_enabled: !!schedules.find((v) => v.source_id === s.id)
          ?.schedule_enabled,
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
        ready: [...this.adapters.values()].some((a) => a.platform === key),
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
    if (override === 'lcdj-wordpress-v1' && origin !== LCDJ_ORIGIN)
      throw new BadRequestException(
        'El adaptador de La Casa de Juana solo admite su dominio exacto.',
      );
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
        if (await this.syncReady())
          await tx.query(
            'INSERT INTO estate_import_sync_sources(source_id,schedule_enabled) VALUES (?,?) ON DUPLICATE KEY UPDATE schedule_enabled=VALUES(schedule_enabled)',
            [sourceId, b.schedule_enabled === true ? 1 : 0],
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
    const syncReady = await this.syncReady();
    const items = await this.db.query<Record<string, unknown>[]>(
      `SELECT i.id,i.external_id,i.url,i.status,i.next_check_at,i.last_attempt_at,i.last_success_at,i.failures,i.last_error ${syncReady ? ',si.property_id,si.manual_requested,p.publication_status,p.slug' : ''} FROM estate_import_items i ${syncReady ? 'LEFT JOIN estate_import_sync_items si ON si.item_id=i.id LEFT JOIN properties p ON p.id=si.property_id' : ''} WHERE i.source_id=? ORDER BY i.next_check_at,i.id LIMIT 30 OFFSET ?`,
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
  async trial(u: Actor, sourceId: string, b: ImportInput) {
    admin(u);
    await this.schema();
    if (!(await this.syncReady()))
      throw new ServiceUnavailableException(
        'Ejecuta ADAPTADOR_LACASADEJUANA.sql primero.',
      );
    const [source] = await this.db.query<SourceRow[]>(
      'SELECT * FROM estate_import_sources WHERE id=?',
      [uuid(sourceId)],
    );
    if (
      !source ||
      source.origin !== LCDJ_ORIGIN ||
      source.adapter_override !== 'lcdj-wordpress-v1' ||
      source.status !== 'active' ||
      !source.approved_at
    )
      throw new BadRequestException(
        'Configura y aprueba el adaptador de La Casa de Juana antes de probar.',
      );
    const ids = Array.isArray(b.ids) ? b.ids : [];
    if (
      ids.length < 1 ||
      ids.length > 5 ||
      !ids.every((id) => typeof id === 'string' && /^(sale|rent):\d+$/.test(id))
    )
      throw new BadRequestException(
        'Indica entre una y cinco fichas: sale:ID o rent:ID.',
      );
    await this.db.transaction(async (tx) => {
      await tx.query(
        'SELECT id FROM estate_import_sources WHERE id=? FOR UPDATE',
        [sourceId],
      );
      for (const externalId of ids as string[]) {
        const id = randomUUID();
        await tx.query(
          "INSERT INTO estate_import_items(id,source_id,external_id,url,next_check_at) VALUES (?,?,?,?,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE next_check_at=IF(status='leased',next_check_at,UTC_TIMESTAMP()),status=IF(status='leased','leased','queued')",
          [
            id,
            sourceId,
            externalId,
            LCDJ_ORIGIN +
              '/' +
              (externalId.startsWith('sale:')
                ? 'propiedades-venta/'
                : 'propiedades-arriendo/'),
          ],
        );
        const [item] = await tx.query<{ id: string }[]>(
          'SELECT id FROM estate_import_items WHERE source_id=? AND external_id=?',
          [sourceId, externalId],
        );
        await tx.query(
          'INSERT INTO estate_import_sync_items(item_id,manual_requested) VALUES (?,1) ON DUPLICATE KEY UPDATE manual_requested=1',
          [item.id],
        );
      }
    });
    void this.tick().catch(() =>
      console.error('Imports trial: consultar estado de la cola.'),
    );
    return { accepted: true, items: ids, automatic_schedule_changed: false };
  }
  async discovery(u: Actor, sourceId: string) {
    admin(u);
    if (!(await this.syncReady()))
      throw new ServiceUnavailableException('Falta el SQL del adaptador.');
    const [source] = await this.db.query<SourceRow[]>(
      'SELECT * FROM estate_import_sources WHERE id=?',
      [uuid(sourceId)],
    );
    if (
      source?.origin !== LCDJ_ORIGIN ||
      source.adapter_override !== 'lcdj-wordpress-v1'
    )
      throw new BadRequestException('Fuente no soportada.');
    for (const operation of ['sale', 'rent'])
      await this.addItem(u, sourceId, {
        external_id: 'discover:' + operation,
        url:
          LCDJ_ORIGIN +
          '/wp-json/wp/v2/propiedades-' +
          (operation === 'sale' ? 'venta' : 'arriendo'),
      });
    await this.db.query(
      "UPDATE estate_import_items SET next_check_at=UTC_TIMESTAMP() WHERE source_id=? AND external_id IN ('discover:sale','discover:rent') AND status='queued'",
      [sourceId],
    );
    return { registered: true };
  }
  // Global DB slot + per-source gap serialize workers across replicas. Expired
  // claims are recovered; a token fences late results from another worker.
  async claim() {
    const syncReady = !!this.lcdj && (await this.syncReady());
    if (!this.workerEnabled && !syncReady) return null;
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
        `SELECT i.* FROM estate_import_items i JOIN estate_import_sources s ON s.id=i.source_id WHERE i.source_id IN (?) AND ((i.status='queued' AND i.next_check_at<=?) OR (i.status='leased' AND i.lease_until<=?)) ${syncReady ? `AND ((${this.workerEnabled ? 1 : 0}=1 AND (COALESCE(s.adapter_override,'')<>'lcdj-wordpress-v1' OR EXISTS(SELECT 1 FROM estate_import_sync_sources ss WHERE ss.source_id=s.id AND ss.schedule_enabled=1))) OR EXISTS(SELECT 1 FROM estate_import_sync_items si WHERE si.item_id=i.id AND si.manual_requested=1))` : ''} ORDER BY ${syncReady ? 'EXISTS(SELECT 1 FROM estate_import_sync_items manual WHERE manual.item_id=i.id AND manual.manual_requested=1) DESC,' : ''} i.next_check_at,i.id LIMIT 1 FOR UPDATE`,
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
        until = new Date(now.getTime() + 300000);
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
    if (this.busy || this.stopping || (!this.workerEnabled && !this.lcdj))
      return;
    this.busy = true;
    try {
      const job = await this.claim();
      if (!job) return;
      const adapter = this.adapter(job.source)!;
      this.abort = new AbortController();
      const abort = this.abort;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let result: ImportResult | undefined;
      let prepared: PreparedLcdj | undefined;
      let error = false;
      try {
        result = await Promise.race([
          adapter.capture({
            url: job.item.url,
            externalId: job.item.external_id,
            signal: abort.signal,
            context: record(
              job.item.payload_json ? JSON.parse(job.item.payload_json) : {},
            ),
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              abort.abort();
              reject(Error('timeout'));
            }, 240000);
          }),
        ]);
        if (
          !result?.data ||
          Array.isArray(result.data) ||
          typeof result.data !== 'object' ||
          Buffer.byteLength(JSON.stringify(result.data)) > 256000
        )
          throw Error('Invalid result');
        if (
          adapter.key === 'lcdj-wordpress-v1' &&
          result.data.kind === 'property' &&
          this.publisher
        )
          prepared = await this.publisher.prepare(
            job.item.id,
            result.data as unknown as LcdjProperty,
            abort.signal,
          );
      } catch {
        error = true;
      } finally {
        if (timeout) clearTimeout(timeout);
        this.abort = undefined;
      }
      await this.db
        .transaction(async (tx) => {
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
          let retryMissing = false;
          if (!failed && adapter.key === 'lcdj-wordpress-v1') {
            if (
              result?.data.kind === 'property' &&
              typeof result.data.url === 'string' &&
              !result.data.missing
            )
              await tx.query(
                'UPDATE estate_import_items SET url=? WHERE id=?',
                [importItemUrl(result.data.url, source.origin), item.id],
              );
            if (result?.data.kind === 'discovery') {
              const entries = Array.isArray(result.data.entries)
                ? result.data.entries
                : [];
              let position = 0;
              for (const v of entries) {
                const e = record(v);
                const url = importItemUrl(e.url, source.origin);
                const id = randomUUID();
                await tx.query(
                  'INSERT INTO estate_import_items(id,source_id,external_id,url,next_check_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE url=VALUES(url)',
                  // Preserve newest-first order within a page, instead of UUID order.
                  [
                    id,
                    source.id,
                    text(e.external_id, 180),
                    url,
                    new Date(now.getTime() + position++ * 1000),
                  ],
                );
              }
            } else if (prepared && this.publisher) {
              const publication = await this.publisher.publish(
                tx,
                item,
                source,
                prepared,
                now,
              );
              retryMissing = publication.retry_missing === true;
            }
          }
          if (adapter.key === 'lcdj-wordpress-v1')
            await tx.query(
              'UPDATE estate_import_sync_items SET manual_requested=0 WHERE item_id=?',
              [item.id],
            );
          const failures = Number(item.failures) + (error ? 1 : 0);
          const next = new Date(
            now.getTime() +
              (failed
                ? importRetry(Math.max(1, failures), item.id)
                : retryMissing
                  ? 5 * 60000
                  : result?.data.kind === 'discovery' &&
                      result.data.complete === false
                    ? 30000
                    : IMPORT_CYCLE_MS),
          );
          if (
            !failed &&
            result?.data.kind === 'discovery' &&
            result.data.complete === true &&
            typeof result.data.cycle_started === 'string'
          ) {
            const target =
              Date.parse(result.data.cycle_started) + IMPORT_CYCLE_MS;
            if (Number.isFinite(target) && target > now.getTime())
              next.setTime(target);
          }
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
                : prepared
                  ? 'Sincronización de publicación completada.'
                  : 'Captura guardada; programación actualizada.',
            ],
          );
        })
        .catch(async () => {
          // Publication failed inside its transaction: keep the old property and
          // release the fenced slot instead of stranding a manual trial.
          await this.db.transaction(async (tx) => {
            const [rt] = await tx.query<RuntimeRow[]>(
              'SELECT *,UTC_TIMESTAMP() now FROM estate_import_runtime WHERE id=1 FOR UPDATE',
            );
            if (rt.lease_token !== job.token) return;
            const now = new Date(rt.now);
            await tx.query(
              "UPDATE estate_import_items SET status='queued',lease_token=NULL,lease_until=NULL,failures=failures+1,last_error='No se pudo guardar la publicación. Revisa el esquema y los datos de la fuente.',next_check_at=? WHERE id=? AND lease_token=?",
              [new Date(now.getTime() + 300000), job.item.id, job.token],
            );
            if (adapter.key === 'lcdj-wordpress-v1')
              await tx.query(
                'UPDATE estate_import_sync_items SET manual_requested=0 WHERE item_id=?',
                [job.item.id],
              );
            await tx.query(
              'UPDATE estate_import_runtime SET item_id=NULL,lease_token=NULL,lease_until=NULL,next_start_at=? WHERE id=1',
              [new Date(now.getTime() + 10000)],
            );
            await tx.query(
              "INSERT INTO estate_import_runs(id,source_id,item_id,started_at,finished_at,outcome,message) VALUES (?,?,?,?,?,'error','No se modificó la publicación anterior; error al guardar.')",
              [randomUUID(), job.source.id, job.item.id, job.started, now],
            );
          });
        });
    } finally {
      this.busy = false;
    }
  }
}
