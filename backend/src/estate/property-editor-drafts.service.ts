import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Actor, isAdmin, uuid } from './rules';
import { EstateService } from './estate.service';
const fields = new Set([
  'title',
  'type_id',
  'operation_type',
  'summary',
  'description',
  'region_id',
  'commune_id',
  'neighborhood',
  'address',
  'latitude',
  'longitude',
  'show_exact_address',
  'price_amount',
  'price_unit',
  'built_area',
  'usable_area',
  'land_area',
  'bedrooms',
  'bathrooms',
  'parking',
  'storage_rooms',
  'construction_year',
  'floors',
  'floor_number',
  'condition_type',
  'common_expenses',
  'contributions',
  'expense_unit',
  'contributions_period',
  'advertiser_id',
]);
type Payload = {
  form: Record<string, string | number | boolean | null>;
  images: { id: string; name: string }[];
  amenities: string[];
};
type Draft = {
  id: string;
  user_id: string;
  payload_json: string;
  revision: number;
  property_id: string | null;
  discarded_at: string | null;
  updated_at: string;
};
@Injectable()
export class PropertyEditorDraftsService {
  constructor(
    private db: DataSource,
    private estate: EstateService,
  ) {}
  private async guard() {
    const [row] = await this.db.query<{ n: number }[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_property_editor_drafts'",
    );
    if (!Number(row.n))
      throw new ServiceUnavailableException(
        'El guardado automático en el servidor todavía no está habilitado. Tu copia del navegador se conserva.',
      );
  }
  private async view(row: Draft, actor: Actor) {
    const payload = JSON.parse(row.payload_json) as Payload;
    // Refresh preview URLs; never persist expiring signatures or trust client URLs.
    const images: { id: string; name: string; url: string }[] = [];
    for (const image of payload.images || []) {
      const [media] = await this.db.query<{ owner_id: string; name: string }[]>(
        'SELECT owner_id,name FROM estate_media WHERE id=?',
        [image.id],
      );
      if (media && (isAdmin(actor) || media.owner_id === actor.id))
        images.push({
          id: image.id,
          name: media.name,
          url: this.estate.mediaUrl(image.id, actor),
        });
    }
    return {
      id: row.id,
      revision: row.revision,
      property_id: row.property_id,
      discarded: !!row.discarded_at,
      updated_at: row.updated_at,
      payload: { ...payload, images },
    };
  }
  async current(actor: Actor) {
    await this.guard();
    const [row] = await this.db.query<Draft[]>(
      'SELECT * FROM estate_property_editor_drafts WHERE user_id=? AND property_id IS NULL AND discarded_at IS NULL ORDER BY updated_at DESC LIMIT 1',
      [actor.id],
    );
    return { draft: row ? await this.view(row, actor) : null };
  }
  async get(actor: Actor, id: string) {
    await this.guard();
    const [row] = await this.db.query<Draft[]>(
      'SELECT * FROM estate_property_editor_drafts WHERE id=? AND user_id=?',
      [uuid(id), actor.id],
    );
    if (!row) throw new NotFoundException('Borrador no encontrado.');
    return this.view(row, actor);
  }
  private validate(raw: unknown, actor: Actor): Payload {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new BadRequestException('Borrador inválido.');
    if (Buffer.byteLength(JSON.stringify(raw)) > 128 * 1024)
      throw new BadRequestException('El borrador supera el tamaño permitido.');
    const input = raw as Record<string, unknown>,
      form: Payload['form'] = {};
    if (
      !input.form ||
      typeof input.form !== 'object' ||
      Array.isArray(input.form)
    )
      throw new BadRequestException('Formulario inválido.');
    for (const [key, value] of Object.entries(input.form)) {
      if (!fields.has(key) || (key === 'advertiser_id' && !isAdmin(actor)))
        continue;
      if (
        value !== null &&
        !['string', 'number', 'boolean'].includes(typeof value)
      )
        throw new BadRequestException('Campo de borrador inválido.');
      if (
        typeof value === 'string' &&
        value.length > (key === 'description' ? 30000 : 1000)
      )
        throw new BadRequestException(
          'Un campo del borrador es demasiado largo.',
        );
      form[key] = value as string | number | boolean | null;
    }
    if (
      !Array.isArray(input.images) ||
      input.images.length > 20 ||
      !Array.isArray(input.amenities) ||
      input.amenities.length > 30
    )
      throw new BadRequestException('Fotografías o características inválidas.');
    const images = input.images.map((image: unknown) => {
      if (!image || typeof image !== 'object')
        throw new BadRequestException('Fotografía inválida.');
      return { id: uuid((image as { id?: unknown }).id), name: '' };
    });
    const amenities = input.amenities.map((value) => {
      if (typeof value !== 'string' || value.length > 40)
        throw new BadRequestException('Característica inválida.');
      return value;
    });
    return { form, images, amenities };
  }
  async save(
    actor: Actor,
    id: string,
    body: { revision?: unknown; payload?: unknown },
  ) {
    await this.guard();
    uuid(id);
    if (!Number.isSafeInteger(body.revision) || Number(body.revision) < 0)
      throw new BadRequestException('Versión de borrador inválida.');
    const payload = this.validate(body.payload, actor);
    await this.db.transaction(async (tx) => {
      await tx.query('SELECT id FROM users WHERE id=? FOR UPDATE', [actor.id]);
      const [row] = await tx.query<Draft[]>(
        'SELECT * FROM estate_property_editor_drafts WHERE id=? FOR UPDATE',
        [id],
      );
      if (row && row.user_id !== actor.id)
        throw new NotFoundException('Borrador no encontrado.');
      if (row?.property_id || row?.discarded_at)
        throw new ConflictException(
          'Este borrador ya se guardó como propiedad o se descartó.',
        );
      if (Number(row?.revision || 0) !== Number(body.revision)) {
        // Recover a lost acknowledgement of the same payload without overwriting edits.
        if (row?.payload_json === JSON.stringify(payload)) return;
        throw new ConflictException(
          'El borrador cambió en otra pestaña o dispositivo. Recupéralo antes de continuar.',
        );
      }
      for (const image of payload.images) {
        const [media] = await tx.query<{ owner_id: string }[]>(
          'SELECT owner_id FROM estate_media WHERE id=?',
          [image.id],
        );
        if (!media || (!isAdmin(actor) && media.owner_id !== actor.id))
          throw new ForbiddenException('Fotografía ajena o inexistente.');
      }
      if (row)
        await tx.query(
          'UPDATE estate_property_editor_drafts SET payload_json=?,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?',
          [JSON.stringify(payload), id],
        );
      else
        await tx.query(
          'INSERT INTO estate_property_editor_drafts(id,user_id,payload_json) VALUES (?,?,?)',
          [id, actor.id, JSON.stringify(payload)],
        );
    });
    return this.get(actor, id);
  }
  async discard(actor: Actor, id: string, revision: unknown) {
    const draft = await this.get(actor, id);
    if (draft.property_id) return { success: true };
    const result = await this.db.query<{ affectedRows: number }>(
      'UPDATE estate_property_editor_drafts SET discarded_at=UTC_TIMESTAMP(3),revision=revision+1 WHERE id=? AND user_id=? AND revision=? AND property_id IS NULL',
      [id, actor.id, Number(revision)],
    );
    if (!result.affectedRows)
      throw new ConflictException(
        'El borrador cambió. Recupéralo antes de descartarlo.',
      );
    return { success: true };
  }
}
