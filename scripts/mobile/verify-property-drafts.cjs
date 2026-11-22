// Disposable fixtures in the isolated local MySQL only. Never grants production permissions.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),{randomUUID}=require('node:crypto'),vm=require('node:vm');
const root=path.resolve(__dirname,'../..'),{DataSource}=require(root+'/backend/node_modules/typeorm'),{JwtService}=require(root+'/backend/node_modules/@nestjs/jwt');
const {EstateService}=require(root+'/backend/dist/estate/estate.service'),{PropertyEditorDraftsService}=require(root+'/backend/dist/estate/property-editor-drafts.service'),{PublicationPermissionsService}=require(root+'/backend/dist/estate/publication-permissions.service'),{PropertyVideoPublicationService}=require(root+'/backend/dist/estate/property-video-publication.service');
let passed=0;const check=v=>{assert.ok(v);passed++;};
(async()=>{const db=new DataSource({type:'mysql',host:'127.0.0.1',port:3327,username:'root',database:'propiedades',extra:{multipleStatements:true}});await db.initialize();
const userId=randomUUID(),advertiserId=randomUUID(),imageId=randomUUID(),draftId=randomUUID(),otherDraft=randomUUID(),videoId=randomUUID();let propertyId;
try{
const [instance]=await db.query('SELECT @@datadir d,@@port p');assert.equal(Number(instance.p),3327);assert.equal(path.resolve(instance.d).toLowerCase(),path.join(root,'tmp/mobile-local/mysql-data').toLowerCase());
const sql=await fs.readFile(root+'/database/BORRADORES_Y_PUBLICACION_DIRECTA.sql','utf8');await db.query(sql);await db.query(sql);passed++;
await db.query("INSERT INTO users(id,email,password,firstName,lastName,role,isActive) VALUES (?,?,'local-only','Draft','QA','vendor',1)",[userId,userId+'@local.invalid']);
await db.query("INSERT INTO advertisers(id,user_id,slug,display_name,status) VALUES (?,?,?,'Local draft QA','approved')",[advertiserId,userId,'qa-'+advertiserId]);
await db.query("INSERT INTO estate_media(id,owner_id,name,content,size_bytes) VALUES (?,?,'local.webp',?,?)",[imageId,userId,Buffer.from('local-test'),10]);
const permissions=new PublicationPermissionsService(db),publication=new PropertyVideoPublicationService(),estate=new EstateService(db,new JwtService({secret:'local-property-draft-check'}),undefined,undefined,undefined,undefined,publication,permissions);
const service=()=>new PropertyEditorDraftsService(db,estate);
const actor=await estate.actor(userId),[administrator]=await db.query("SELECT id FROM users WHERE role='admin' LIMIT 1"),admin=await estate.actor(administrator.id);
check(!actor.direct_publication);check((await estate.publicationAllowance(actor)).direct_publication===false);
const payload={form:{title:'Casa dictada',description:'Información incompleta',price_amount:'',bedrooms:0,address:'Dirección privada de prueba'},images:[{id:imageId,name:'x',url:'https://untrusted.invalid'}],amenities:['garden']};
const saved=await service().save(actor,draftId,{revision:0,payload});check(saved.revision===1&&saved.payload.form.bedrooms===0);
check(saved.payload.images[0].url.startsWith('/api/')&&!saved.payload.images[0].url.includes('untrusted'));
const resumed=(await service().current(actor)).draft;check(resumed.id===draftId&&resumed.payload.form.address===payload.form.address);
const [usage]=await db.query('SELECT COUNT(*) n FROM properties WHERE advertiser_id=?',[advertiserId]);check(Number(usage.n)===0);
check((await service().save(actor,draftId,{revision:0,payload})).revision===1); // lost response, same content.
await assert.rejects(service().get({...actor,id:randomUUID()},draftId),/no encontrado/);passed++;
await assert.rejects(service().save(actor,draftId,{revision:0,payload:{...payload,form:{title:'stale edit'}}}),/cambió/);passed++;
const next=await service().save(actor,draftId,{revision:1,payload:{...payload,form:{...payload.form,title:'Título más reciente'}}});check(next.revision===2);
await assert.rejects(service().discard(actor,draftId,1),/cambió/);passed++;
const [place]=await db.query('SELECT id,region_id FROM estate_communes LIMIT 1');
const complete={title:'Terreno de prueba del borrador',description:'Un terreno de prueba con toda la información necesaria para revisar su publicación.',type_id:'land',land_area:'200',price_amount:'50000000',price_unit:'CLP',region_id:String(place.region_id),commune_id:String(place.id),media_ids:[imageId],amenity_ids:[]};
const created=await estate.saveProperty(actor,{...complete,editor_draft_id:draftId,editor_draft_revision:2});propertyId=created.id;
check((await service().get(actor,draftId)).property_id===propertyId);check((await service().current(actor)).draft===null);
const repeated=await estate.saveProperty(actor,{...complete,editor_draft_id:draftId,editor_draft_revision:2});check(repeated.id===propertyId);
const [one]=await db.query('SELECT COUNT(*) n FROM properties WHERE advertiser_id=?',[advertiserId]);check(Number(one.n)===1);
await assert.rejects(estate.setStatus(actor,propertyId,{status:'published'}),/Transición/);passed++;
await estate.setStatus(actor,propertyId,{status:'pending_review'});
const state=async()=>{const [p]=await db.query('SELECT publication_status FROM properties WHERE id=?',[propertyId]);return p.publication_status;};
check((await state())==='pending_review');
await assert.rejects(estate.updateUser(actor,userId,{direct_publication:true}),/administración/);passed++;
await assert.rejects(estate.updateUser(admin,userId,{direct_publication:'true'}),/Indica/);passed++;
await estate.updateUser(admin,userId,{direct_publication:true});check((await estate.actor(userId)).direct_publication===true);
check((await estate.users(admin)).find(u=>u.id===userId).direct_publication===1);
// Only the intended video is promoted by an explicit authorized publication.
await db.query("INSERT INTO property_videos(id,property_id,created_by,title,size_bytes,status) VALUES (?,?,?,'Local approval QA',100,'draft')",[videoId,propertyId,userId]);
await db.transaction(tx=>publication.link(tx,videoId,propertyId,userId,'pending_review',true));
await estate.setStatus(actor,propertyId,{status:'pending_review'});check((await state())==='published');
const [video]=await db.query('SELECT status FROM property_videos WHERE id=?',[videoId]);check(video.status==='published');
await estate.saveProperty(actor,{title:'Terreno actualizado sin publicar automáticamente'},propertyId);check((await state())==='paused');
await estate.setStatus(actor,propertyId,{status:'published'});check((await state())==='published');
await estate.setStatus(actor,propertyId,{status:'paused'});
await estate.updateUser(admin,userId,{direct_publication:false});
await assert.rejects(estate.setStatus({...actor,direct_publication:true},propertyId,{status:'published'}),/Transición/);passed++;
await estate.setStatus(actor,propertyId,{status:'pending_review'});check((await state())==='pending_review');
await estate.updateUser(admin,userId,{direct_publication:true});await db.query("UPDATE advertisers SET status='suspended' WHERE id=?",[advertiserId]);
await assert.rejects(estate.setStatus(actor,propertyId,{status:'published'}),/Aprueba/);passed++;
// A different draft never materializes a second property beyond the free plan.
await service().save(actor,otherDraft,{revision:0,payload});
await assert.rejects(estate.saveProperty(actor,{...complete,editor_draft_id:otherDraft,editor_draft_revision:1}),/límite/);passed++;
await service().discard(actor,otherDraft,1);check((await service().get(actor,otherDraft)).discarded);
await assert.rejects(service().save(actor,otherDraft,{revision:2,payload}),/descartó/);passed++;
const ts=require(root+'/frontend/node_modules/typescript'),context={exports:{}};vm.runInNewContext(ts.transpileModule(await fs.readFile(root+'/frontend/src/lib/property-editor-draft.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,context);const helper=context.exports;
check(!helper.hasEditorContent(helper.editorPayload({type_id:'house',price_unit:'CLP'},[],[])));
check(helper.hasEditorContent(helper.editorPayload({bedrooms:0},[],[])));
check(!('access_token' in helper.editorPayload({title:'x',access_token:'secret',direct_publication:true},[],[]).form));
const raw=JSON.stringify({version:1,owner:userId,id:draftId,revision:1,updated_at:new Date().toISOString(),payload,dirty:true});
check(helper.readEditorDraft(raw,userId).payload.form.title==='Casa dictada');check(helper.readEditorDraft(raw,'other')===null);check(helper.readEditorDraft('{broken',userId)===null);
console.log(JSON.stringify({passed,realSql:true,productionPermissionsChanged:0}));
}finally{
await db.query('DELETE FROM estate_property_video_publication WHERE video_id=?',[videoId]);await db.query('DELETE FROM property_videos WHERE id=?',[videoId]);
if(propertyId){for(const table of ['property_status_history','property_media','property_amenities','property_private_locations'])await db.query(`DELETE FROM ${table} WHERE property_id=?`,[propertyId]);await db.query('DELETE FROM properties WHERE id=?',[propertyId]);}
await db.query('DELETE FROM estate_property_editor_drafts WHERE user_id=?',[userId]);await db.query('DELETE FROM estate_user_publication_permissions WHERE user_id=?',[userId]);await db.query('DELETE FROM estate_media WHERE id=?',[imageId]);await db.query('DELETE FROM advertisers WHERE id=?',[advertiserId]);await db.query('DELETE FROM users WHERE id=?',[userId]);await db.destroy();}
})().catch(e=>{console.error(e.message);process.exitCode=1});
