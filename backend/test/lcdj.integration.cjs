// Disposable verified local MySQL only; all remote responses are fixtures.
const { DataSource } = require('typeorm'),
  { ConfigService } = require('@nestjs/config'),
  { ImportsService } = require('../dist/estate/imports.service'),
  { LcdjAdapter } = require('../dist/estate/lcdj-adapter'),
  { LcdjPublisher } = require('../dist/estate/lcdj-publisher.service'),
  { ImportMissing } = require('../dist/estate/lcdj-http.service'),
  fs = require('fs'),
  path = require('path'),
  assert = require('assert/strict'),
  sharp = require('sharp');
(async () => {
  const db = new DataSource({
    type: 'mysql',
    host: '127.0.0.1',
    port: 3317,
    username: 'root',
    database: 'propiedades',
    timezone: 'Z',
    extra: { multipleStatements: true },
  });
  await db.initialize();
  const [instance] = await db.query('SELECT @@datadir d,@@port p');
  assert.equal(+instance.p, 3317);
  assert.equal(
    path.resolve(instance.d).toLowerCase(),
    path.resolve(__dirname, '../../tmp/qa-mysql-data').toLowerCase(),
  );
  const sourceId = 'a55ae727-e207-4dc7-a966-b9b729115ca1',
    admin = { id: 'qa-admin', role: 'admin' };
  let checks = 0;
  const check = (x) => {
    assert.ok(x);
    checks++;
  };
  try {
    await db.query(
      fs.readFileSync(
        path.resolve(__dirname, '../../database/IMPORTACIONES_PROPIEDADES.sql'),
        'utf8',
      ),
    );
    await db.query(
      fs.readFileSync(
        path.resolve(__dirname, '../../database/ADAPTADOR_LACASADEJUANA.sql'),
        'utf8',
      ),
    );
    const image = await sharp({
      create: { width: 50, height: 40, channels: 3, background: '#779977' },
    })
      .jpeg()
      .toBuffer();
    let mode = 'available',
      price = '1000';
    let requests = 0;
    const fixture = (id) => ({
      id,
      status: 'publish',
      link: `https://lacasadejuana.cl/propiedades-venta/${id===900002?'townhouse':'departamento'}/providencia/qa-${id}/`,
      title: { rendered: 'Departamento QA ' + id },
      modified_gmt: '2026-01-01T00:00:00',
      acf: {
        _project_meta_status: mode,
        _project_meta_price: price,
        detalles_principales: '2d+1b | 2 estac+1 bod | 60/70 m2',
      },
      _embedded: {
        'wp:featuredmedia': [
          { source_url: 'https://lacasadejuana.cl/wp-content/uploads/qa.jpg' },
        ],
      },
    });
    const http = {
      json: async (url) => {
        requests++;
        if (mode === 'missing') throw new ImportMissing();
        const m = /\/(90000[12])\?/.exec(url);
        if (m) return fixture(+m[1]);
        return [
          {
            id: 900002,
            link: fixture(900002).link,
            acf: { _project_meta_status: 'available' },
          },
        ];
      },
      get: async () => ({ bytes: image, type: 'image/jpeg' }),
    };
    const adapter = new LcdjAdapter(http),
      publisher = new LcdjPublisher(db, http),
      service = new ImportsService(
        db,
        new ConfigService({ IMPORTS_WORKER_ENABLED: 'false' }),
        adapter,
        publisher,
      );
    await service.installLcdj(admin);
    await service.installLcdj(admin);
    checks += 2;
    const [source] = await db.query(
      'SELECT * FROM estate_import_sources WHERE id=?',
      [sourceId],
    );
    await service.saveSource(
      admin,
      {
        ...source,
        platform: 'wordpress',
        adapter_override: adapter.key,
        status: 'active',
        reviewed: true,
        schedule_enabled: false,
        min_gap_seconds: 10,
      },
      sourceId,
    );
    async function run(id) {
      await db.query(
        'UPDATE estate_import_runtime SET lease_token=NULL,lease_until=NULL,next_start_at=NULL WHERE id=1',
      );
      await db.query(
        'UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',
        [sourceId],
      );
      await service.trial(admin, sourceId, { ids: ['sale:' + id] });
      for (let n = 0; n < 100; n++) {
        const [r] = await db.query(
          'SELECT i.status,si.manual_requested,si.property_id FROM estate_import_items i JOIN estate_import_sync_items si ON si.item_id=i.id WHERE i.source_id=? AND external_id=?',
          [sourceId, 'sale:' + id],
        );
        if (r?.status === 'queued' && !r.manual_requested) return r;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw Error('Trial did not finish');
    }
    const first = await run(900001);
    check(!!first.property_id);
    let [p] = await db.query('SELECT * FROM properties WHERE id=?', [
      first.property_id,
    ]);
    check(p.publication_status === 'published' && p.price_unit === 'UF');
    check(p.parking === 2 && p.storage_rooms === 1);
    check(
      p.commune_id && p.built_area === '70.0000' && p.usable_area === '60.0000',
    );
    check(!p.description.includes('prop_descripcion'));
    const media = await db.query(
      'SELECT media_id FROM property_media WHERE property_id=?',
      [p.id],
    );
    check(media.length === 1);
    const id = first.property_id;
    price = '1100';
    const again = await run(900001);
    check(again.property_id === id);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(Number(p.price_amount) === 1100);
    check(
      (
        await db.query(
          'SELECT media_id FROM property_media WHERE property_id=?',
          [id],
        )
      )[0].media_id === media[0].media_id,
    );
    mode = 'prerented';
    await run(900001);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(p.publication_status === 'paused');
    mode = 'available';
    await run(900001);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(p.publication_status === 'published');
    mode = 'missing';
    await run(900001);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(p.publication_status === 'published');
    await db.query(
      'UPDATE estate_import_sync_items SET missing_since=UTC_TIMESTAMP()-INTERVAL 10 MINUTE WHERE property_id=?',
      [id],
    );
    await run(900001);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(p.publication_status === 'paused');
    mode = 'available';
    await db.query(
      "UPDATE properties SET publication_status='archived' WHERE id=?",
      [id],
    );
    await run(900001);
    [p] = await db.query('SELECT * FROM properties WHERE id=?', [id]);
    check(p.publication_status === 'archived');
    const [schedule] = await db.query(
      'SELECT schedule_enabled FROM estate_import_sync_sources WHERE source_id=?',
      [sourceId],
    );
    check(schedule.schedule_enabled === 0);
    const count = requests;
    await service.tick();
    check(requests === count);
    await service.discovery(admin, sourceId);
    const stats=(await service.overview(admin)).sources.find(s=>s.id===sourceId);
    check(Number(stats.discovery_tasks)===2);
    check(Number(stats.total)===Number(stats.properties_registered)+Number(stats.discovery_tasks));
    const [linked]=await db.query('SELECT COUNT(si.property_id) n FROM estate_import_sync_items si JOIN estate_import_items i ON i.id=si.item_id WHERE i.source_id=?',[sourceId]);
    check(Number(stats.properties_imported)===Number(linked.n));
    check(
      (await service.details(admin, sourceId)).items.some(
        (i) => i.external_id === 'discover:sale',
      ),
    );
    const scheduled=new ImportsService(db,new ConfigService({IMPORTS_WORKER_ENABLED:'true'}),adapter,publisher);
    await db.query('UPDATE estate_import_sync_sources SET schedule_enabled=1 WHERE source_id=?',[sourceId]);
    await db.query("UPDATE estate_import_items SET status='paused' WHERE source_id=? AND external_id='discover:rent'",[sourceId]);
    for(let pass=0;pass<2;pass++){await db.query('UPDATE estate_import_runtime SET next_start_at=NULL WHERE id=1');await db.query('UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',[sourceId]);await scheduled.tick();}
    const [discovered]=await db.query("SELECT p.publication_status,p.type_id FROM estate_import_sync_items si JOIN estate_import_items i ON i.id=si.item_id JOIN properties p ON p.id=si.property_id WHERE i.source_id=? AND i.external_id='sale:900002'",[sourceId]);check(discovered?.publication_status==='published'&&discovered.type_id==='house');
    const progress=(await scheduled.overview(admin)).sources.find(s=>s.id===sourceId).discovery_progress.find(p=>p.operation==='sale');
    check(progress.order==='newest'&&progress.pages_reviewed===1&&progress.properties_seen===1&&progress.properties_found===1&&progress.complete);
    // An operator repair runs before older ordinary jobs, with the same global slot.
    await db.query("UPDATE estate_import_items SET next_check_at=UTC_TIMESTAMP()-INTERVAL 1 HOUR WHERE source_id=? AND external_id='discover:sale'",[sourceId]);
    const [manual]=await db.query("SELECT id FROM estate_import_items WHERE source_id=? AND external_id='sale:900002'",[sourceId]);
    await db.query('UPDATE estate_import_items SET next_check_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=?',[manual.id]);
    await db.query('UPDATE estate_import_sync_items SET manual_requested=1 WHERE item_id=?',[manual.id]);
    await db.query('UPDATE estate_import_runtime SET next_start_at=NULL WHERE id=1');await db.query('UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',[sourceId]);
    const repair=await scheduled.claim();check(repair?.item.id===manual.id);
    await db.query("UPDATE estate_import_items SET status='queued',lease_token=NULL,lease_until=NULL WHERE id=?",[manual.id]);
    await db.query('UPDATE estate_import_runtime SET item_id=NULL,lease_token=NULL,lease_until=NULL,next_start_at=NULL WHERE id=1 AND lease_token=?',[repair.token]);
    console.log(
      JSON.stringify({
        passed: true,
        checks,
        externalRequests: 0,
        productionConnections: 0,
        features: [
          'publish',
          'price update',
          'idempotency',
          'unavailable withdrawal',
          'two missing confirmations',
          'archived respected',
          'automatic schedule stays off',
          'discovery registered',
        ],
      }),
    );
  } finally {
    const rows = await db.query(
      "SELECT i.id,si.property_id FROM estate_import_items i LEFT JOIN estate_import_sync_items si ON si.item_id=i.id WHERE i.source_id=? AND (i.external_id IN ('sale:900001','sale:900002','discover:sale','discover:rent'))",
      [sourceId],
    );
    for (const row of rows) {
      if (row.property_id) {
        await db.query(
          'DELETE FROM property_status_history WHERE property_id=?',
          [row.property_id],
        );
        await db.query('DELETE FROM property_media WHERE property_id=?', [
          row.property_id,
        ]);
      }
      await db.query('DELETE FROM estate_import_runs WHERE item_id=?', [
        row.id,
      ]);
      await db.query('DELETE FROM estate_import_sync_items WHERE item_id=?', [
        row.id,
      ]);
      await db.query('DELETE FROM estate_import_items WHERE id=?', [row.id]);
      if (row.property_id)
        await db.query('DELETE FROM properties WHERE id=?', [row.property_id]);
    }
    await db.query('UPDATE estate_import_sync_sources SET schedule_enabled=0 WHERE source_id=?',[sourceId]);
    await db.query(
      "UPDATE estate_import_sources SET status='pending',approved_at=NULL WHERE id=?",
      [sourceId],
    );
    await db.destroy();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
