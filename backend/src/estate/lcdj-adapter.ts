import { Injectable } from '@nestjs/common';
import { ImportAdapter, ImportResult } from './import-adapters';
import {
  LcdjHttpService,
  ImportMissing,
  ImportPageEnd,
} from './lcdj-http.service';
export const LCDJ_ORIGIN = 'https://lacasadejuana.cl';
export const LCDJ_DISCOVERY_VERSION = 2;
export const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const scalar = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : '';
const plain = (v: unknown) =>
  scalar(v)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .trim();
export type LcdjProperty = {
  kind: 'property';
  available: boolean;
  missing?: boolean;
  id: number;
  url: string;
  title: string;
  operation_type: 'sale' | 'rent';
  type_id: 'house' | 'apartment';
  commune_slug: string;
  price_amount: string;
  price_unit: 'UF';
  bedrooms: number;
  bathrooms: number;
  parking: number | null;
  storage_rooms: number | null;
  built_area: number;
  usable_area: number | null;
  land_area: number | null;
  neighborhood: string;
  cover_url: string;
  source_status: string;
  modified: string;
  business_id: string;
};
export function normalizeLcdj(raw: unknown): LcdjProperty {
  const p = record(raw),
    a = record(p.acf),
    url = new URL(String(p.link));
  if (url.origin !== LCDJ_ORIGIN) throw Error('Ficha de otro origen.');
  const parts = url.pathname.split('/').filter(Boolean),
    operation =
      parts[0] === 'propiedades-venta'
        ? 'sale'
        : parts[0] === 'propiedades-arriendo'
          ? 'rent'
          : null;
  const type =
    parts[1] === 'departamento'
      ? 'apartment'
      : ['casa', 'townhouse'].includes(parts[1])
        ? 'house'
        : null;
  if (!operation || !type) throw Error('Tipo de propiedad pendiente de mapeo.');
  const state = scalar(a._project_meta_status);
  const available = state === 'available' && p.status === 'publish';
  const detail = plain(a.detalles_principales);
  // Only explicit quantities; "estac+bod" confirms presence, not a count.
  const parking = detail.match(
    /\b(\d{1,2})\s*estac(?:ionamientos?)?\b(?![.\s]*(?:de\s*)?visitas?)/i,
  );
  const storage = detail.match(/\b(\d{1,2})\s*bod(?:egas?)?\b/i);
  const bed = detail.match(/(?:^|\s)(\d+)\s*d\b/i),
    bath = detail.match(/(?:\+|\s)(\d+)\s*b\b/i),
    area = detail.match(/(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*m[²2]/i);
  const first = Number(area?.[1]?.replace(',', '.')),
    second = Number(area?.[2]?.replace(',', '.'));
  const embedded = record(p._embedded),
    media = Array.isArray(embedded['wp:featuredmedia'])
      ? record(embedded['wp:featuredmedia'][0])
      : {};
  const cover = scalar(media.source_url);
  const value = scalar(a._project_meta_price);
  if (
    available &&
    (!/^\d+(\.\d{1,4})?$/.test(value) ||
      Number(value) <= 0 ||
      !bed ||
      !bath ||
      !(first > 0) ||
      !(second > 0) ||
      !cover)
  )
    throw Error(
      'Ficha incompleta: revisar precio, superficies, dormitorios, baños o imagen.',
    );
  if (cover) {
    const image = new URL(cover);
    if (
      image.origin !== LCDJ_ORIGIN ||
      !image.pathname.startsWith('/wp-content/uploads/')
    )
      throw Error('Imagen fuera del origen permitido.');
  }
  return {
    kind: 'property',
    available,
    id: Number(p.id),
    url: url.href,
    title: plain(record(p.title).rendered).slice(0, 180),
    operation_type: operation,
    type_id: type,
    commune_slug: decodeURIComponent(parts[2] || ''),
    price_amount: value,
    price_unit: 'UF',
    bedrooms: Number(bed?.[1] || 0),
    bathrooms: Number(bath?.[1] || 0),
    parking: parking
      ? Number(parking[1])
      : /\bsin\s+estac(?:ionamientos?)?\b/i.test(detail)
        ? 0
        : null,
    storage_rooms: storage
      ? Number(storage[1])
      : /\bsin\s+bod(?:egas?)?\b/i.test(detail)
        ? 0
        : null,
    built_area: type === 'house' ? first : second,
    usable_area: type === 'apartment' ? first : null,
    land_area: type === 'house' ? second : null,
    neighborhood: plain(a._project_meta_town).slice(0, 120),
    cover_url: cover,
    source_status: state,
    modified: scalar(p.modified_gmt),
    business_id: scalar(a.id_del_negocio),
  };
}
const fields =
  'id,link,title,type,status,modified_gmt,acf._project_meta_status,acf._project_meta_price,acf.detalles_principales,acf.metros_cuadrados,acf._project_meta_town,acf.id_del_negocio,_embedded,_links';
@Injectable()
export class LcdjAdapter implements ImportAdapter {
  key = 'lcdj-wordpress-v1';
  platform = 'wordpress';
  label = 'La Casa de Juana · WordPress REST';
  constructor(private http: LcdjHttpService) {}
  async capture(input: {
    url: string;
    externalId: string;
    signal: AbortSignal;
    context?: Record<string, unknown>;
  }): Promise<ImportResult> {
    if (new URL(input.url).origin !== LCDJ_ORIGIN)
      throw Error('Este adaptador solo admite La Casa de Juana.');
    if (input.externalId.startsWith('discover:')) {
      const operation =
        input.externalId === 'discover:sale'
          ? 'sale'
          : input.externalId === 'discover:rent'
            ? 'rent'
            : null;
      if (!operation) throw Error('Descubrimiento inválido.');
      // A changed ordering must restart at page one, never reuse an ascending cursor.
      const continuing =
        input.context?.scan_version === LCDJ_DISCOVERY_VERSION &&
        Number(input.context?.next_page) > 1 &&
        typeof input.context?.cycle_started === 'string' &&
        Number.isFinite(Date.parse(input.context.cycle_started));
      const page = continuing ? Number(input.context?.next_page) : 1;
      if (!Number.isInteger(page) || page > 10000)
        throw Error('Página inválida.');
      const cycleStarted = continuing
        ? String(input.context!.cycle_started)
        : new Date().toISOString();
      const previousIds =
        continuing && Array.isArray(input.context?.found_ids)
          ? input.context.found_ids.filter(
              (id): id is number => Number.isSafeInteger(id) && Number(id) > 0,
            )
          : [];
      const previousSeen = continuing
        ? Number(input.context?.properties_seen) || 0
        : 0;
      const type =
        operation === 'sale' ? 'propiedades-venta' : 'propiedades-arriendo';
      // Keep one cutoff throughout the cycle so newly published posts do not shift pages.
      const path = `/wp-json/wp/v2/${type}?per_page=20&page=${page}&orderby=date&order=desc&before=${encodeURIComponent(cycleStarted)}&_fields=id,link,acf._project_meta_status`;
      let response: { items: unknown; pages?: number };
      try {
        response = this.http.page
          ? await this.http.page(path, input.signal)
          : { items: await this.http.json(path, input.signal) };
      } catch (e) {
        if (e instanceof ImportPageEnd)
          return {
            data: {
              kind: 'discovery',
              entries: [],
              next_page: 1,
              complete: true,
              scan_version: LCDJ_DISCOVERY_VERSION,
              cycle_started: cycleStarted,
              pages_reviewed: page - 1,
              total_pages: page - 1,
              properties_seen: previousSeen,
              properties_found: new Set(previousIds).size,
              found_ids: previousIds,
            },
          };
        throw e;
      }
      const raw = response.items;
      if (!Array.isArray(raw)) throw Error('Listado inválido.');
      const entries = raw
        .map((v) => record(v))
        .filter(
          (v) =>
            Number.isSafeInteger(v.id) &&
            Number(v.id) > 0 &&
            record(v.acf)._project_meta_status === 'available',
        )
        .map((v) => ({
          external_id: operation + ':' + String(v.id),
          url: String(v.link),
        }));
      const foundIds = [
        ...new Set([
          ...previousIds,
          ...entries.map((e) => Number(e.external_id.split(':')[1])),
        ]),
      ];
      return {
        data: {
          kind: 'discovery',
          scan_version: LCDJ_DISCOVERY_VERSION,
          pages_reviewed: page,
          total_pages: response.pages ?? (raw.length < 20 ? page : null),
          properties_seen: previousSeen + raw.length,
          properties_found: foundIds.length,
          found_ids: foundIds,
          entries,
          next_page: (
            response.pages !== undefined
              ? page < response.pages
              : raw.length === 20
          )
            ? page + 1
            : 1,
          complete:
            response.pages !== undefined
              ? page >= response.pages
              : raw.length < 20,
          cycle_started: cycleStarted,
        },
      };
    }
    const match = /^(sale|rent):(\d+)$/.exec(input.externalId);
    if (!match) throw Error('Identificador de propiedad inválido.');
    try {
      const raw = await this.http.json(
        `/wp-json/wp/v2/propiedades-${match[1] === 'sale' ? 'venta' : 'arriendo'}/${match[2]}?_embed=wp:featuredmedia&_fields=${fields}`,
        input.signal,
      );
      const data = normalizeLcdj(raw);
      if (data.id !== Number(match[2]) || data.operation_type !== match[1])
        throw Error('La ficha no coincide con su identificador.');
      return { data: { ...data } };
    } catch (e) {
      if (e instanceof ImportMissing)
        return {
          data: {
            kind: 'property',
            missing: true,
            id: Number(match[2]),
            available: false,
            url: input.url,
          },
        };
      throw e;
    }
  }
}
