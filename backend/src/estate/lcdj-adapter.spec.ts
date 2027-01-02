import { normalizeLcdj, LcdjAdapter } from './lcdj-adapter';
import { LcdjHttpService, ImportPageEnd } from './lcdj-http.service';
import { publicImportIP } from './lcdj-http.service';
const fixture = () => ({
  id: 42,
  status: 'publish',
  type: 'propiedades-venta',
  link: 'https://lacasadejuana.cl/propiedades-venta/departamento/providencia/prueba-42/',
  title: { rendered: 'Departamento de prueba' },
  modified_gmt: '2026-01-01T00:00:00',
  acf: {
    _project_meta_status: 'available',
    _project_meta_price: '12900',
    detalles_principales: '3d+2b | estac+bod | 150/170 m2',
    metros_cuadrados: '170/150',
    _project_meta_town: 'Barrio de ejemplo',
  },
  _embedded: {
    'wp:featuredmedia': [
      { source_url: 'https://lacasadejuana.cl/wp-content/uploads/cover.webp' },
    ],
  },
});
describe('La Casa de Juana', () => {
  it('reinicia el cursor antiguo y pide primero los anuncios recientes', async () => {
    const http = { page: jest.fn().mockResolvedValue({ items: [], pages: 1 }) };
    const adapter = new LcdjAdapter(http as unknown as LcdjHttpService);
    const result = await adapter.capture({
      url: 'https://lacasadejuana.cl/',
      externalId: 'discover:sale',
      context: { next_page: 22, cycle_started: '2026-01-01T00:00:00.000Z' },
      signal: new AbortController().signal,
    });
    const url = new URL(
      http.page.mock.calls[0][0] as string,
      'https://lacasadejuana.cl',
    );
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('orderby')).toBe('date');
    expect(url.searchParams.get('order')).toBe('desc');
    expect(url.searchParams.get('before')).toBe(result.data.cycle_started);
    expect(result.data).toMatchObject({
      scan_version: 2,
      pages_reviewed: 1,
      properties_found: 0,
      properties_seen: 0,
      complete: true,
    });
  });
  it('acumula progreso, deduplica encontrados y conserva la fecha de corte', async () => {
    const http = {
      page: jest.fn().mockResolvedValue({
        items: [
          {
            id: 3,
            link: 'https://lacasadejuana.cl/3',
            acf: { _project_meta_status: 'available' },
          },
          {
            id: 2,
            link: 'https://lacasadejuana.cl/2',
            acf: { _project_meta_status: 'available' },
          },
          {
            id: 1,
            link: 'https://lacasadejuana.cl/1',
            acf: { _project_meta_status: 'sold' },
          },
        ],
        pages: 3,
      }),
    };
    const adapter = new LcdjAdapter(http as unknown as LcdjHttpService);
    const result = await adapter.capture({
      url: 'https://lacasadejuana.cl/',
      externalId: 'discover:rent',
      context: {
        scan_version: 2,
        next_page: 2,
        cycle_started: '2026-01-01T00:00:00.000Z',
        properties_seen: 20,
        found_ids: [3, 4],
      },
      signal: new AbortController().signal,
    });
    expect(result.data).toMatchObject({
      pages_reviewed: 2,
      total_pages: 3,
      properties_found: 3,
      properties_seen: 23,
      next_page: 3,
      complete: false,
      cycle_started: '2026-01-01T00:00:00.000Z',
    });
    expect(
      new URL(
        http.page.mock.calls[0][0] as string,
        'https://lacasadejuana.cl',
      ).searchParams.get('before'),
    ).toBe('2026-01-01T00:00:00.000Z');
  });
  it('reinicia las métricas en el siguiente ciclo y no cuenta la página inexistente', async () => {
    const http = { page: jest.fn().mockResolvedValue({ items: [], pages: 1 }) };
    const adapter = new LcdjAdapter(http as unknown as LcdjHttpService);
    const result = await adapter.capture({
      url: 'https://lacasadejuana.cl/',
      externalId: 'discover:sale',
      context: {
        scan_version: 2,
        next_page: 1,
        complete: true,
        properties_seen: 80,
        found_ids: [3],
        cycle_started: '2026-01-01T00:00:00.000Z',
      },
      signal: new AbortController().signal,
    });
    expect(result.data).toMatchObject({
      pages_reviewed: 1,
      properties_found: 0,
      properties_seen: 0,
    });
    http.page.mockRejectedValue(new ImportPageEnd());
    const ended = await adapter.capture({
      url: 'https://lacasadejuana.cl/',
      externalId: 'discover:sale',
      context: {
        scan_version: 2,
        next_page: 4,
        properties_seen: 60,
        found_ids: [3],
        cycle_started: '2026-01-01T00:00:00.000Z',
      },
      signal: new AbortController().signal,
    });
    expect(ended.data).toMatchObject({
      pages_reviewed: 3,
      total_pages: 3,
      properties_seen: 60,
      properties_found: 1,
      complete: true,
    });
  });
  it('termina listados múltiplos de 20 mediante el total de páginas', async () => {
    const http = {
      page: jest.fn().mockResolvedValue({
        items: Array.from({ length: 20 }, (_, i) => ({
          id: i + 1,
          link: 'https://lacasadejuana.cl/a',
          acf: { _project_meta_status: 'available' },
        })),
        pages: 1,
      }),
    };
    const adapter = new LcdjAdapter(http as unknown as LcdjHttpService);
    const r = await adapter.capture({
      url: 'https://lacasadejuana.cl/',
      externalId: 'discover:sale',
      signal: new AbortController().signal,
    });
    expect(r.data.complete).toBe(true);
    expect(r.data.next_page).toBe(1);
  });
  it('reinicia el cursor si el catálogo se acortó mientras se recorría', async () => {
    const adapter = new LcdjAdapter({
      page: async () => {
        throw new ImportPageEnd();
      },
    } as unknown as LcdjHttpService);
    expect(
      (
        await adapter.capture({
          url: 'https://lacasadejuana.cl/',
          externalId: 'discover:sale',
          context: { next_page: 90 },
          signal: new AbortController().signal,
        })
      ).data,
    ).toMatchObject({ complete: true, next_page: 1, entries: [] });
  });
  it('normaliza hechos sin copiar la descripción del origen', () => {
    const p = normalizeLcdj(fixture());
    expect(p).toMatchObject({
      available: true,
      price_amount: '12900',
      price_unit: 'UF',
      bedrooms: 3,
      bathrooms: 2,
      built_area: 170,
      usable_area: 150,
      commune_slug: 'providencia',
    });
    expect(p).not.toHaveProperty('prop_descripcion');
  });
  it('separa superficie construida y terreno en casas', () => {
    const f = fixture();
    f.link = f.link.replace('/departamento/', '/casa/');
    f.acf.detalles_principales = '4d+4b | d+b servicio | 210/893 m2';
    expect(normalizeLcdj(f)).toMatchObject({
      type_id: 'house',
      built_area: 210,
      land_area: 893,
      bedrooms: 4,
      bathrooms: 4,
    });
  });
  it('no trata publish como disponibilidad comercial', () => {
    const f = fixture();
    f.acf._project_meta_status = 'prerented';
    expect(normalizeLcdj(f).available).toBe(false);
    f.acf._project_meta_status = 'unknown';
    expect(normalizeLcdj(f).available).toBe(false);
  });
  it('importa townhouse como casa y conserva las superficies construida y de terreno',()=>{
    const f=fixture();f.link=f.link.replace('/departamento/','/townhouse/');
    expect(normalizeLcdj(f)).toMatchObject({type_id:'house',built_area:150,land_area:170,usable_area:null});
  });
  it('importa cantidades explícitas de estacionamientos y bodegas sin inventarlas', () => {
    const f = fixture();
    for (const [detail, parking, storage_rooms] of [
      ['5d+3b | 4 estac | 167/352 m2', 4, null],
      ['2d+2b | 2 estacionamientos+1 bodega | 80/90 m2', 2, 1],
      ['2d+2b | 1estac+2bod | 80/90 m2', 1, 2],
      ['2d+2b | estac+bod | 80/90 m2', null, null],
      ['2d+2b | sin estacionamiento, sin bodega | 80/90 m2', 0, 0],
      ['2d+2b | 3 estac de visitas | 80/90 m2', null, null],
      ['2d+2b | 3 estac. de visita | 80/90 m2', null, null],
    ] as const) {
      f.acf.detalles_principales = detail;
      expect(normalizeLcdj(f)).toMatchObject({ parking, storage_rooms });
    }
  });
  it('rechaza precio inválido, datos incompletos e imagen ajena', () => {
    for (const change of [
      (f: ReturnType<typeof fixture>) => (f.acf._project_meta_price = '0'),
      (f: ReturnType<typeof fixture>) =>
        (f.acf.detalles_principales = 'sin superficies'),
      (f: ReturnType<typeof fixture>) =>
        (f._embedded['wp:featuredmedia'][0].source_url =
          'https://evil.com/a.jpg'),
    ]) {
      const f = fixture();
      change(f);
      expect(() => normalizeLcdj(f)).toThrow();
    }
  });
  it('permite solo IP públicas, incluso para IPv4 mapeada en IPv6', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '192.168.1.1',
      '::1',
      '::ffff:127.0.0.1',
      'fc00::1',
      '0.0.0.0',
    ])
      expect(publicImportIP(ip)).toBe(false);
    expect(publicImportIP('8.8.8.8')).toBe(true);
  });
});
