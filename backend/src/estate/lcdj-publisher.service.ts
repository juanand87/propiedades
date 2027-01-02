import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { createHash, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import sharp from 'sharp';
import { LcdjHttpService } from './lcdj-http.service';
import { LcdjProperty, LCDJ_ORIGIN } from './lcdj-adapter';
import { slugify } from './rules';
const OWNER = 'd65e0bfd-6ff0-46ba-9beb-983c3dbf6c73';
const ADVERTISER = '5e61d025-b6a3-4d22-ab17-7ed8ef989c4a';
async function locationFor(db: DataSource | EntityManager, slug: string) {
  const rows = await db.query<
    { id: number; region_id: number; name: string }[]
  >('SELECT id,region_id,name FROM estate_communes');
  const matches = rows.filter((c) => slugify(c.name) === slug);
  if (matches.length !== 1)
    throw Error('Comuna sin correspondencia inequívoca en Chile.');
  return matches[0];
}
export type PreparedLcdj = { data: LcdjProperty; cover?: Buffer; hash: string };
@Injectable()
export class LcdjPublisher {
  constructor(
    private db: DataSource,
    private http: LcdjHttpService,
  ) {}
  async prepare(
    itemId: string,
    data: LcdjProperty,
    signal: AbortSignal,
  ): Promise<PreparedLcdj> {
    const hash = createHash('sha256')
      .update(JSON.stringify(data))
      .digest('hex');
    if (!data.available) return { data, hash };
    await locationFor(this.db, data.commune_slug);
    const [previous] = await this.db.query<
      { cover_url: string; property_id: string }[]
    >(
      'SELECT cover_url,property_id FROM estate_import_sync_items WHERE item_id=?',
      [itemId],
    );
    const [image] = previous?.property_id
      ? await this.db.query<{ id: string }[]>(
          'SELECT media_id id FROM property_media WHERE property_id=? LIMIT 1',
          [previous.property_id],
        )
      : [];
    if (previous?.cover_url === data.cover_url && image) return { data, hash };
    const remote = await this.http.get(data.cover_url, signal, 5 * 1024 * 1024);
    if (!/^image\/(jpeg|png|webp)(;|$)/i.test(remote.type))
      throw Error('Formato de imagen no admitido.');
    const cover = await sharp(remote.bytes, { limitInputPixels: 40000000 })
      .rotate()
      .resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    if (cover.length > 2 * 1024 * 1024) throw Error('Imagen demasiado grande.');
    return { data, hash, cover };
  }
  async publish(
    tx: EntityManager,
    item: { id: string; source_id: string },
    source: { origin: string },
    prepared: PreparedLcdj,
    now: Date,
  ) {
    if (source.origin !== LCDJ_ORIGIN)
      throw Error('Publicación de otro origen bloqueada.');
    await tx.query(
      'INSERT IGNORE INTO estate_import_sync_items(item_id) VALUES (?)',
      [item.id],
    );
    const [sync] = await tx.query<
      {
        property_id: string | null;
        last_source_hash: string | null;
        missing_since: Date | null;
        missing_count: number;
      }[]
    >('SELECT * FROM estate_import_sync_items WHERE item_id=? FOR UPDATE', [
      item.id,
    ]);
    const d = prepared.data;
    if (d.missing) {
      const count = sync.missing_count + 1;
      const confirmed =
        count >= 2 &&
        sync.missing_since &&
        now.getTime() - new Date(sync.missing_since).getTime() >= 300000;
      await tx.query(
        'UPDATE estate_import_sync_items SET missing_count=?,missing_since=COALESCE(missing_since,?) WHERE item_id=?',
        [count, now, item.id],
      );
      if (confirmed && sync.property_id)
        await this.pause(
          tx,
          sync.property_id,
          'Anuncio de origen no encontrado en dos comprobaciones.',
        );
      return { retry_missing: !confirmed, property_id: sync.property_id };
    }
    await tx.query(
      'UPDATE estate_import_sync_items SET missing_count=0,missing_since=NULL WHERE item_id=?',
      [item.id],
    );
    if (!d.available) {
      if (sync.property_id)
        await this.pause(
          tx,
          sync.property_id,
          'No disponible en la corredora de origen.',
        );
      return { property_id: sync.property_id };
    }
    const location = await locationFor(tx, d.commune_slug);
    const password = await bcrypt.hash(randomUUID() + randomUUID(), 12);
    await tx.query(
      "INSERT IGNORE INTO users(id,email,password,firstName,lastName,role,isActive,requirePasswordChange,createdBy,createdAt,updatedAt) VALUES (?,?,?,'Importaciones','La Casa de Juana','vendor',1,0,'self-registration',UTC_TIMESTAMP(),UTC_TIMESTAMP())",
      [OWNER, 'importaciones-lcdj@propiedades.invalid', password],
    );
    const [owner] = await tx.query<{ isActive: number }[]>(
      'SELECT isActive FROM users WHERE id=? AND email=?',
      [OWNER, 'importaciones-lcdj@propiedades.invalid'],
    );
    if (!owner?.isActive) throw Error('Cuenta de importación no disponible.');
    await tx.query(
      "INSERT IGNORE INTO advertisers(id,user_id,slug,display_name,kind,status,description) VALUES (?,?,'la-casa-de-juana-importaciones','La Casa de Juana','agency','approved','Anuncios importados desde el sitio público de la corredora. Consulta el enlace original para información y contacto actualizados.')",
      [ADVERTISER, OWNER],
    );
    const [advertiser] = await tx.query<{ status: string; user_id: string }[]>(
      'SELECT status,user_id FROM advertisers WHERE id=?',
      [ADVERTISER],
    );
    if (advertiser?.status !== 'approved' || advertiser.user_id !== OWNER)
      throw Error('Anunciante de importación suspendido o inválido.');
    if (!sync.property_id && !prepared.cover)
      throw Error('Falta imagen para publicar.');
    const id = sync.property_id || randomUUID();
    if (sync.property_id) {
      const [p] = await tx.query<
        { advertiser_id: string; publication_status: string }[]
      >(
        'SELECT advertiser_id,publication_status FROM properties WHERE id=? FOR UPDATE',
        [id],
      );
      if (!p || p.advertiser_id !== ADVERTISER)
        throw Error('No se modifican publicaciones de otros anunciantes.');
      if (['archived', 'rejected'].includes(p.publication_status))
        return { property_id: id, held: true };
      if (
        sync.last_source_hash === prepared.hash &&
        p.publication_status === 'published'
      )
        return { property_id: id };
    }
    const description = `${d.type_id === 'apartment' ? 'Departamento' : 'Casa'} en ${d.operation_type === 'sale' ? 'venta' : 'arriendo'}, ${d.commune_slug.replace(/-/g, ' ')}. ${d.bedrooms} dormitorios y ${d.bathrooms} baños. Superficie construida: ${d.built_area} m².${d.usable_area ? ' Superficie útil: ' + d.usable_area + ' m².' : ''}${d.land_area ? ' Terreno: ' + d.land_area + ' m².' : ''} Publicación de La Casa de Juana. Revisa la ficha original para conocer los detalles y coordinar una visita.`;
    if (!sync.property_id)
      await tx.query(
        'INSERT INTO properties(id,advertiser_id,created_by,code,slug,title,description) VALUES (?,?,?,?,?,?,?)',
        [
          id,
          ADVERTISER,
          OWNER,
          'I-' + id.slice(0, 8).toUpperCase(),
          slugify(d.title).slice(0, 140) + '-' + id.slice(0, 8),
          d.title,
          description,
        ],
      );
    await tx.query(
      "UPDATE properties SET title=?,description=?,type_id=?,operation_type=?,price_amount=?,price_unit=?,region_id=?,commune_id=?,neighborhood=?,built_area=?,usable_area=?,land_area=?,bedrooms=?,bathrooms=?,parking=?,storage_rooms=?,availability='available',publication_status='published',published_at=COALESCE(published_at,?),updated_at=?,revision=revision+1 WHERE id=? AND advertiser_id=?",
      [
        d.title,
        description,
        d.type_id,
        d.operation_type,
        d.price_amount,
        d.price_unit,
        location.region_id,
        location.id,
        d.neighborhood,
        d.built_area,
        d.usable_area,
        d.land_area,
        d.bedrooms,
        d.bathrooms,
        d.parking ?? null,
        d.storage_rooms ?? null,
        now,
        now,
        id,
        ADVERTISER,
      ],
    );
    if (prepared.cover) {
      const mediaId = randomUUID();
      await tx.query(
        'INSERT INTO estate_media(id,owner_id,name,content,size_bytes) VALUES (?,?,?,?,?)',
        [mediaId, OWNER, d.title, prepared.cover, prepared.cover.length],
      );
      await tx.query('DELETE FROM property_media WHERE property_id=?', [id]);
      await tx.query(
        'INSERT INTO property_media(property_id,media_id,sort_order,alt_text) VALUES (?,?,0,?)',
        [id, mediaId, d.title],
      );
    }
    await tx.query(
      'UPDATE estate_import_sync_items SET property_id=?,last_source_hash=?,cover_url=? WHERE item_id=?',
      [id, prepared.hash, d.cover_url, item.id],
    );
    await tx.query(
      "INSERT INTO property_status_history(id,property_id,actor_id,previous_status,next_status,note) VALUES (?,?,?,'imported','published','Sincronización con el anuncio original de La Casa de Juana.')",
      [randomUUID(), id, OWNER],
    );
    return { property_id: id };
  }
  private async pause(tx: EntityManager, id: string, reason: string) {
    await tx.query(
      "UPDATE properties SET publication_status='paused',moderation_reason=?,updated_at=UTC_TIMESTAMP(),revision=revision+1 WHERE id=? AND advertiser_id=? AND publication_status='published'",
      [reason, id, ADVERTISER],
    );
  }
}
