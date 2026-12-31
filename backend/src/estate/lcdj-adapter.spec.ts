import { normalizeLcdj } from './lcdj-adapter';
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
