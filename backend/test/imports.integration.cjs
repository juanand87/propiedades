// No remote DB, HTTP requests or production data. Run after backend build.
const {DataSource}=require('typeorm'),{ConfigService}=require('@nestjs/config'),{ImportsService}=require('../dist/estate/imports.service'),fs=require('fs'),path=require('path'),assert=require('assert/strict'),crypto=require('crypto');
const root=path.resolve(__dirname,'../..');
(async()=>{
 const db=new DataSource({type:'mysql',host:'127.0.0.1',port:3317,username:'root',database:'propiedades',timezone:'Z',extra:{connectionLimit:8,multipleStatements:true}});await db.initialize();let sources=[];let checks=0;
 const check=(v)=>{assert.ok(v);checks++;};
 try{
  const [instance]=await db.query('SELECT @@datadir location,@@port port');assert.equal(+instance.port,3317);assert.equal(path.resolve(instance.location).toLowerCase(),path.join(root,'tmp/qa-mysql-data').toLowerCase());
  const sql=fs.readFileSync(path.join(root,'database/IMPORTACIONES_PROPIEDADES.sql'),'utf8');await db.query('SET SESSION SQL_SAFE_UPDATES=1');await db.query(sql);await db.query(sql);checks+=2;
  const admin={id:crypto.randomUUID(),role:'admin'},vendor={...admin,role:'vendor'};
  const svc=new ImportsService(db,new ConfigService({IMPORTS_WORKER_ENABLED:'true'}));
  const other=new ImportsService(db,new ConfigService({IMPORTS_WORKER_ENABLED:'true'}));
  // Exercise actual HTTP routes and JWT guard without starting a worker timer.
  const {Test}=require('@nestjs/testing'),{JwtService}=require('@nestjs/jwt'),{EstateGuard}=require('../dist/estate/estate.guard'),{ImportsController}=require('../dist/estate/imports.controller'),supertest=require('supertest');
  const jwt=new JwtService({secret:crypto.randomBytes(48).toString('hex')});
  const guard=new EstateGuard(jwt,{actor:async id=>id==='admin'?admin:vendor});
  const httpService=new ImportsService(db,new ConfigService({IMPORTS_WORKER_ENABLED:'false'}));
  const module=await Test.createTestingModule({controllers:[ImportsController],providers:[{provide:ImportsService,useValue:httpService}]}).overrideGuard(EstateGuard).useValue(guard).compile();
  const app=module.createNestApplication({logger:false});app.setGlobalPrefix('api');await app.init();
  try {const http=supertest(app.getHttpServer());await http.get('/api/admin/imports').expect(401);await http.get('/api/admin/imports').set('Authorization','Bearer '+jwt.sign({sub:'vendor'},{audience:'estate-session'})).expect(403);await http.get('/api/admin/imports').set('Authorization','Bearer '+jwt.sign({sub:'admin'},{audience:'estate-session'})).expect(200);checks+=3;}finally{await app.close();}
  const overview=await svc.overview(admin);check(overview.sources.some(s=>s.origin==='https://lacasadejuana.cl'&&s.status==='pending'&&!s.adapter_ready));
  await db.query(fs.readFileSync(path.join(root,'database/PROCESADOR_IMPORTACIONES.sql'),'utf8'));
  const [processorBefore]=await db.query('SELECT enabled,revision FROM estate_import_processor WHERE id=1');
  try {
    await assert.rejects(()=>svc.setProcessor(vendor,{enabled:true,revision:processorBefore.revision}));checks++;
    await assert.rejects(()=>svc.setProcessor(admin,{enabled:'true',revision:processorBefore.revision}));checks++;
    const disabled=await svc.setProcessor(admin,{enabled:false,revision:processorBefore.revision});check(!disabled.worker_enabled);
    check(!(await other.overview(admin)).worker_enabled); // persisted override shared by replicas, despite env=true
    await assert.rejects(()=>svc.setProcessor(admin,{enabled:true,revision:processorBefore.revision}));checks++;
    const enabled=await svc.setProcessor(admin,{enabled:true,revision:disabled.processor_revision});check(enabled.worker_enabled);
    check((await httpService.overview(admin)).worker_enabled); // panel can enable an env=false replica
  } finally {await db.query('UPDATE estate_import_processor SET enabled=?,revision=? WHERE id=1',[processorBefore.enabled,processorBefore.revision]);await svc.overview(admin);await other.overview(admin);}
  await assert.rejects(()=>svc.overview(vendor));checks++;
  const suffix=crypto.randomUUID().slice(0,8);const base={name:'QA import '+suffix,origin:'https://qa-'+suffix+'.example.com',platform:'shopify',status:'pending',min_gap_seconds:30};
  const created=await svc.saveSource(admin,base);sources.push(created.id);
  await assert.rejects(()=>svc.saveSource(admin,{...base,origin:'https://evil.example.com',status:'active',reviewed:true}));checks++;
  await svc.addItem(admin,created.id,{external_id:'one',url:base.origin+'/one'});
  await svc.addItem(admin,created.id,{external_id:'two',url:base.origin+'/two'});
  const first=await svc.details(admin,created.id);check(first.total===2);
  await svc.addItem(admin,created.id,{external_id:'one',url:base.origin+'/new-one'});
  const repeated=await svc.details(admin,created.id);check(repeated.total===2);assert.deepEqual(repeated.items.map(i=>[i.id,i.next_check_at]),first.items.map(i=>[i.id,i.next_check_at]));checks++;
  await assert.rejects(()=>svc.addItem(admin,created.id,{external_id:'bad',url:'https://evil.example.com/one'}));checks++;
  await db.query('UPDATE estate_import_items SET next_check_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE source_id=?',[created.id]);
  check(await svc.claim()===null); // pending source, no implementation
  let calls=0;const adapter={key:'shopify',label:'Fake QA only',platform:'shopify',capture:async()=>{calls++;return {data:{title:'QA',price:'10'}};}};
  svc.adapters.set('shopify',adapter);other.adapters.set('shopify',adapter);
  await svc.saveSource(admin,{...base,status:'active',reviewed:true,revision:1},created.id);
  const claims=await Promise.all([svc.claim(),other.claim()]);check(claims.filter(Boolean).length===1);check(calls===0);
  const claim=claims.find(Boolean);await db.query('UPDATE estate_import_runtime SET lease_until=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id=1');await db.query('UPDATE estate_import_items SET lease_until=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE id=?',[claim.item.id]);await db.query('UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',[created.id]);
  await Promise.all([svc.tick(),other.tick()]);check(calls===1);
  const [done]=await db.query('SELECT * FROM estate_import_items WHERE id=?',[claim.item.id]);check(done.status==='queued'&&done.last_success_at&&done.payload_json.includes('QA'));const diff=new Date(done.next_check_at)-new Date(done.last_success_at);check(diff===48*3600000);
  check(await svc.claim()===null); // global cooldown + source pause
  const [waiting]=await db.query('SELECT * FROM estate_import_items WHERE source_id=? AND id<>?',[created.id,done.id]);
  await db.query('UPDATE estate_import_runtime SET next_start_at=NULL WHERE id=1');await db.query('UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',[created.id]);
  adapter.capture=async()=>{throw Error('PRIVATE ERROR NEVER STORED');};await svc.tick();const [failed]=await db.query('SELECT * FROM estate_import_items WHERE id=?',[waiting.id]);check(failed.failures===1&&failed.status==='queued'&&!failed.last_error.includes('PRIVATE'));check(new Date(failed.next_check_at)-new Date(failed.last_attempt_at)>=300000);
  // Pause during in-flight capture: fence results, no staged payload accepted.
  await db.query('UPDATE estate_import_items SET next_check_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=?',[waiting.id]);await db.query('UPDATE estate_import_runtime SET next_start_at=NULL WHERE id=1');await db.query('UPDATE estate_import_sources SET next_request_at=NULL WHERE id=?',[created.id]);
  adapter.capture=async()=>{await db.query("UPDATE estate_import_sources SET status='paused',revision=revision+1 WHERE id=?",[created.id]);return {data:{mustNotPersist:true}};};await svc.tick();const [paused]=await db.query('SELECT * FROM estate_import_items WHERE id=?',[waiting.id]);check(!paused.payload_json);const [run]=await db.query('SELECT outcome FROM estate_import_runs WHERE item_id=? ORDER BY finished_at DESC,id DESC',[waiting.id]);check((await db.query("SELECT id FROM estate_import_runs WHERE item_id=? AND outcome='discarded'",[waiting.id])).length===1);
  await svc.itemStatus(admin,waiting.id,{status:'paused'});check((await svc.details(admin,created.id)).items.some(i=>i.id===waiting.id&&i.status==='paused'));
  await assert.rejects(()=>svc.saveSource(admin,{...base,revision:1},created.id));checks++;
  console.log(JSON.stringify({passed:true,checks,productionConnections:0,externalRequests:0,coverage:['repeatable SQL','admin access','unsupported adapters blocked','idempotent registration','cross-replica claim','expired lease recovery','48h cadence','global and source cooldown','backoff','pause during capture','revision conflict']}));
 }finally{
  const [sync]=await db.query("SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_import_sync_sources'");
  try{for(const id of sources){await db.query('DELETE FROM estate_import_runs WHERE source_id=?',[id]);if(Number(sync.n)){const items=await db.query('SELECT id FROM estate_import_items WHERE source_id=?',[id]);for(const item of items)await db.query('DELETE FROM estate_import_sync_items WHERE item_id=?',[item.id]);}await db.query('DELETE FROM estate_import_items WHERE source_id=?',[id]);if(Number(sync.n))await db.query('DELETE FROM estate_import_sync_sources WHERE source_id=?',[id]);await db.query('DELETE FROM estate_import_sources WHERE id=?',[id]);}}finally{await db.destroy();}
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
