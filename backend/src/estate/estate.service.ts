import { profileIdentity } from './profile-identity';
import { InquiryWorkflowService } from './inquiry-workflow.service';
import { propertyFilters } from './property-filters';
import { membershipPlans, MembershipPlan } from './membership';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'node:crypto';
import { ImageStorageService } from './image-storage.service';
import { VideoStorageService } from './video-storage.service';
import { ConfigService } from '@nestjs/config';
import { ReviewMailService } from './review-mail.service';
import { PropertyVideoPublicationService } from './property-video-publication.service';
import { PublicationPermissionsService } from './publication-permissions.service';
import * as bcrypt from 'bcrypt';
import sharp from 'sharp';
import { DEMO_ADVERTISER_ID } from './demo-properties';
import { designMediaIds, readDesign, validateDesign } from './site-design';
import { readBrokerDesign, validateBrokerDesign } from './broker-site';
import {
  Actor,
  admin,
  choice,
  decimal,
  email,
  integer,
  isAdmin,
  ownership,
  slugify,
  text,
  transition,
  uuid,
  uploadName,
} from './rules';

const selection = `SELECT p.*,(SELECT COUNT(*) FROM property_favorites pf WHERE pf.property_id=p.id) favorite_count,a.display_name,a.slug advertiser_slug,a.phone,a.whatsapp,a.public_email,r.name region_name,c.name commune_name FROM properties p JOIN advertisers a ON a.id=p.advertiser_id JOIN users owner ON CONVERT(owner.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id AND owner.isActive=1 LEFT JOIN estate_regions r ON r.id=p.region_id LEFT JOIN estate_communes c ON c.id=p.commune_id`;
const numericFields = [
  'bedrooms',
  'bathrooms',
  'parking',
  'storage_rooms',
  'construction_year',
  'floors',
  'floor_number',
];
const decimalFields = [
  'price_amount',
  'built_area',
  'usable_area',
  'land_area',
  'common_expenses',
  'contributions',
];
const publicFields = [
  'id',
  'code',
  'slug',
  'title',
  'summary',
  'description',
  'type_id',
  'operation_type',
  'price_amount',
  'price_unit',
  'region_id',
  'commune_id',
  'region_name',
  'commune_name',
  'neighborhood',
  'show_exact_address',
  'built_area',
  'usable_area',
  'land_area',
  'bedrooms',
  'bathrooms',
  'parking',
  'storage_rooms',
  'construction_year',
  'condition_type',
  'floors',
  'floor_number',
  'common_expenses',
  'contributions',
  'expense_unit',
  'contributions_period',
  'availability',
  'featured',
  'published_at',
  'created_at',
  'updated_at',
];

@Injectable()
export class EstateService {
  constructor(
    readonly db: DataSource,
    private jwt: JwtService,
    @Optional() private images?: ImageStorageService,
    @Optional() private videos?: VideoStorageService,
    @Optional() private config?: ConfigService,
    @Optional() private reviewMail?: ReviewMailService,
    @Optional() private videoPublication?: PropertyVideoPublicationService,
    @Optional() private publicationPermissions?: PublicationPermissionsService,
    @Optional() private inquiryWorkflow?: InquiryWorkflowService,
  ) {}
  private attempts = new Map<string, { n: number; reset: number }>();
  get onboardingEnabled() {
    return this.config?.get('USER_ONBOARDING_ENABLED') === 'true';
  }
  async chooseAccount(u: Actor, body: any) {
    if (!this.onboardingEnabled)
      throw new ServiceUnavailableException(
        'El registro de perfiles estará disponible pronto.',
      );
    const kind = choice(body.account_type, ['buyer', 'seller']);
    await this.db.transaction(async (tx) => {
      await tx.query('SELECT id FROM users WHERE id=? FOR UPDATE', [u.id]);
      if (body.profile_kind !== undefined) {
        const selected = choice(body.profile_kind, [
          'person',
          'agent',
          'company',
        ]);
        const [existing] = await tx.query<{ user_id: string }[]>(
          'SELECT user_id FROM estate_profile_identity WHERE user_id=?',
          [u.id],
        );
        if (existing)
          await tx.query(
            'UPDATE estate_profile_identity SET profile_kind=? WHERE user_id=?',
            [selected, u.id],
          );
        else
          await tx.query(
            'INSERT INTO estate_profile_identity(user_id,profile_kind,username) VALUES (?,?,?)',
            [u.id, selected, 'u' + u.id.replace(/-/g, '').slice(0, 29)],
          );
      }
      const [identity] = await tx.query<{ profile_kind: string }[]>(
        'SELECT profile_kind FROM estate_profile_identity WHERE user_id=?',
        [u.id],
      );
      const advertiserKind =
        identity?.profile_kind === 'company'
          ? 'agency'
          : identity?.profile_kind === 'agent'
            ? 'broker'
            : 'owner';
      const [a] = await tx.query(
        'SELECT id,status FROM advertisers WHERE user_id=?',
        [u.id],
      );
      if (kind === 'seller' && a?.status === 'suspended')
        throw new ForbiddenException('Tu perfil está suspendido.');
      if (kind === 'seller' && !a) {
        const id = randomUUID();
        await tx.query(
          "INSERT INTO advertisers(id,user_id,slug,display_name,kind,status) VALUES (?,?,?,?,?,'pending')",
          [
            id,
            u.id,
            `${slugify(u.firstName)}-${id.slice(0, 8)}`,
            u.firstName,
            advertiserKind,
          ],
        );
      }
      await tx.query(
        'INSERT INTO estate_account_profiles(user_id,account_type) VALUES (?,?) ON DUPLICATE KEY UPDATE account_type=VALUES(account_type)',
        [u.id, kind],
      );
    });
    return this.actor(u.id);
  }
  async membership(userId: string, db: Pick<DataSource, 'query'> = this.db) {
    const [row] = await db.query(
      'SELECT plan FROM estate_user_memberships WHERE user_id=?',
      [userId],
    );
    const plan = (row?.plan ?? 'free') as MembershipPlan;
    return { plan, ...membershipPlans[plan] };
  }
  async publicationAllowance(u: Actor) {
    const plan = await this.membership(u.id);
    const limit = isAdmin(u) ? null : plan.properties;
    const [row] = await this.db.query(
      'SELECT COUNT(*) n FROM properties WHERE advertiser_id=?',
      [u.advertiser_id || ''],
    );
    const [videoUsage] =
      this.config?.get('PROPERTY_VIDEOS_ENABLED') === 'true'
        ? await this.db.query(
            "SELECT COUNT(*) n FROM property_videos WHERE created_by=? AND status<>'archived'",
            [u.id],
          )
        : [{ n: 0 }];
    return {
      direct_publication:
        isAdmin(u) ||
        (await this.publicationPermissions?.allowed(u.id)) === true,
      used: Number(row.n),
      video_used: Number(videoUsage.n),
      plan: plan.plan,
      free_limit: limit,
      video_limit: isAdmin(u) ? null : plan.videos,
      can_create: limit === null || Number(row.n) < limit,
      message:
        limit === null
          ? 'Cuenta administrativa sin límite de propiedades.'
          : `Plan ${plan.name}: hasta ${limit} ${limit === 1 ? 'propiedad' : 'propiedades'}.`,
    };
  }
  private readonly unknownPasswordHash = bcrypt.hashSync(
    'estate-auth-timing-sentinel',
    12,
  );
  throttle(key: string, maximum = 8, window = 15 * 60_000) {
    const now = Date.now();
    if (this.attempts.size > 10000)
      for (const [k, v] of this.attempts)
        if (v.reset < now) this.attempts.delete(k);
    const entry = this.attempts.get(key);
    if (!entry || entry.reset < now) {
      this.attempts.set(key, { n: 1, reset: now + window });
      return;
    }
    if (++entry.n > maximum)
      throw new BadRequestException(
        'Demasiados intentos. Espera unos minutos.',
      );
  }
  async health() {
    try {
      if (this.config?.get('SOCIAL_VIDEOS_ENABLED') === 'true') {
        for (const table of [
          'estate_video_profiles',
          'estate_video_follows',
          'estate_video_likes',
          'estate_video_saves',
          'estate_video_comments',
        ])
          await this.db.query(`SELECT * FROM ${table} LIMIT 0`);
        const [column] = await this.db.query(
          "SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='property_videos' AND COLUMN_NAME='property_id'",
        );
        if (column?.IS_NULLABLE !== 'YES')
          throw new Error('Social video migration pending');
      }
      if (this.onboardingEnabled)
        await this.db.query(
          'SELECT user_id,account_type FROM estate_account_profiles LIMIT 0',
        );
      if (this.config?.get('GOOGLE_AUTH_ENABLED') === 'true') {
        await this.db.query(
          'SELECT google_sub,user_id FROM estate_google_identities LIMIT 0',
        );
        await this.db.query(
          'SELECT id,poll_hash,launch_hash,nonce,verifier,status,user_id,expires_at FROM estate_google_requests LIMIT 0',
        );
      }
      const rows = await this.db.query(
        "SELECT version FROM estate_migrations WHERE version IN ('001_real_estate','002_locations','003_identity')",
      );
      if (this.images?.enabled)
        await this.db.query(
          'SELECT media_id,object_key,bucket,size_bytes,sha256,status FROM estate_media_objects LIMIT 0',
        );
      if (this.config?.get('PROPERTY_VIDEOS_ENABLED') === 'true') {
        await this.db.query('SELECT id FROM property_videos LIMIT 0');
        await this.db.query(
          'SELECT video_id,duration_ms,content_digest FROM property_video_recordings LIMIT 0',
        );
        if (this.videos?.enabled)
          await this.db.query(
            'SELECT video_id,object_key,bucket,sha256,status FROM property_video_objects LIMIT 0',
          );
      }
      return {
        service: 'propiedades',
        schemaReady: rows.length === 3,
        imageStorage: {
          version: 1,
          provider: this.images?.enabled ? 'spaces' : 'database',
        },
        videoStorage: {
          version: 1,
          provider:
            this.config?.get('PROPERTY_VIDEOS_ENABLED') !== 'true'
              ? 'disabled'
              : this.videos?.enabled
                ? 'spaces'
                : 'local',
        },
      };
    } catch {
      return { service: 'propiedades', schemaReady: false };
    }
  }
  async ready() {
    const h = await this.health();
    if (!h.schemaReady)
      throw new ServiceUnavailableException(
        'Esquema inmobiliario pendiente. Ejecuta el SQL de actualización.',
      );
    return h;
  }
  async actor(id: string): Promise<Actor> {
    const [u] = await this.db.query(
      'SELECT u.id,u.email,u.role,u.firstName,a.id advertiser_id,a.status advertiser_status FROM users u LEFT JOIN advertisers a ON a.user_id=CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci WHERE u.id=? AND u.isActive=1',
      [id],
    );
    if (!u) throw new UnauthorizedException('La cuenta no está activa.');
    if (this.onboardingEnabled) {
      const [profile] = await this.db.query(
        'SELECT account_type FROM estate_account_profiles WHERE user_id=?',
        [id],
      );
      u.account_type = profile
        ? profile.account_type
        : u.advertiser_id
          ? 'seller'
          : null;
    }
    u.direct_publication =
      isAdmin(u) || (await this.publicationPermissions?.allowed(u.id)) === true;
    return u;
  }
  async login(body: any, ip: string, panel = false) {
    this.throttle(`login:${ip}`, 12);
    const address = email(body.email);
    const [u] = await this.db.query(
      'SELECT id,password,isActive,role FROM users WHERE email=?',
      [address],
    );
    const valid = await bcrypt
      .compare(
        typeof body.password === 'string' ? body.password.slice(0, 200) : '',
        u?.password || this.unknownPasswordHash,
      )
      .catch(() => false);
    if (!u || !valid || !u.isActive || (panel && u.role !== 'admin'))
      throw new UnauthorizedException('Correo o contraseña incorrectos.');
    const actor = await this.actor(u.id);
    return {
      access_token: this.jwt.sign({ sub: u.id, aud: 'estate-session' }),
      refresh_token: this.refreshCredential(u.id, u.password),
      user: actor,
    };
  }
  private refreshCredential(id: string, password: string) {
    return this.jwt.sign(
      {
        sub: id,
        aud: 'estate-refresh',
        stamp: createHash('sha256').update(password).digest('hex'),
      },
      { expiresIn: '365d' },
    );
  }
  async persistentSession(actor: Actor) {
    const [user] = await this.db.query(
      'SELECT password FROM users WHERE id=? AND isActive=1',
      [actor.id],
    );
    if (!user) throw new UnauthorizedException('La cuenta no está activa.');
    return {
      access_token: this.jwt.sign({ sub: actor.id, aud: 'estate-session' }),
      refresh_token: this.refreshCredential(actor.id, user.password),
      user: actor,
    };
  }
  async refreshSession(body: { refresh_token?: unknown }, ip: string) {
    this.throttle('refresh:' + ip, 120);
    let payload: { sub: string; stamp: string };
    try {
      payload = await this.jwt.verifyAsync(String(body?.refresh_token || ''), {
        audience: 'estate-refresh',
      });
    } catch {
      throw new UnauthorizedException('Inicia sesión nuevamente.');
    }
    const [user] = await this.db.query(
      'SELECT password FROM users WHERE id=? AND isActive=1',
      [uuid(payload.sub)],
    );
    if (
      !user ||
      payload.stamp !== createHash('sha256').update(user.password).digest('hex')
    )
      throw new UnauthorizedException('Inicia sesión nuevamente.');
    return this.persistentSession(await this.actor(payload.sub));
  }
  async register(
    body: {
      email?: unknown;
      firstName?: unknown;
      lastName?: unknown;
      password?: unknown;
      profile_kind?: unknown;
      username?: unknown;
      display_name?: unknown;
    },
    ip: string,
  ) {
    this.throttle(`register:${ip}`, 5, 3600_000);
    const address = email(body.email),
      firstName = text(body.firstName, 100),
      lastName = text(body.lastName, 100);
    if (
      !firstName ||
      !lastName ||
      typeof body.password !== 'string' ||
      body.password.length < 10 ||
      Buffer.byteLength(body.password) > 72
    )
      throw new BadRequestException(
        'Completa nombre, apellido y una contraseña de 10 a 72 bytes.',
      );
    const identity =
      body.profile_kind !== undefined || body.username !== undefined
        ? profileIdentity(body)
        : null;
    if (identity) {
      const [schema] = await this.db.query<{ n: number }[]>(
        "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_profile_identity'",
      );
      if (!Number(schema?.n))
        throw new ServiceUnavailableException(
          'Los tipos de perfil están pendientes de configurar.',
        );
    }
    const id = randomUUID(),
      password = await bcrypt.hash(body.password, 12);
    try {
      await this.db.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO users(id,email,password,firstName,lastName,role,isActive,requirePasswordChange,createdBy,createdAt,updatedAt) VALUES (?,?,?,?,?,'customer',1,0,'self-registration',UTC_TIMESTAMP(),UTC_TIMESTAMP())",
          [id, address, password, firstName, lastName],
        );
        if (identity) {
          await tx.query(
            'INSERT INTO estate_video_profiles(user_id,display_name) VALUES (?,?)',
            [id, identity.display_name],
          );
          await tx.query(
            'INSERT INTO estate_profile_identity(user_id,profile_kind,username) VALUES (?,?,?)',
            [id, identity.profile_kind, identity.username],
          );
        }
      });
    } catch (e: unknown) {
      const error = e as { code?: string; sqlMessage?: string };
      if (
        error.code === 'ER_DUP_ENTRY' &&
        String(error.sqlMessage).includes('profile_username')
      )
        throw new ConflictException('Ese @usuario ya está en uso. Elige otro.');
      if (error.code === 'ER_DUP_ENTRY')
        throw new ConflictException('Ese correo ya tiene una cuenta.');
      throw e;
    }
    return {
      access_token: this.jwt.sign({ sub: id, aud: 'estate-session' }),
      refresh_token: this.refreshCredential(id, password),
      user: await this.actor(id),
    };
  }
  async changePassword(u: Actor, b: any) {
    const [row] = await this.db.query('SELECT password FROM users WHERE id=?', [
      u.id,
    ]);
    if (!(await bcrypt.compare(String(b.currentPassword || ''), row.password)))
      throw new BadRequestException('Contraseña actual incorrecta.');
    if (
      typeof b.newPassword !== 'string' ||
      b.newPassword.length < 10 ||
      Buffer.byteLength(b.newPassword) > 72
    )
      throw new BadRequestException(
        'La nueva contraseña debe tener de 10 a 72 bytes.',
      );
    await this.db.query(
      'UPDATE users SET password=?,requirePasswordChange=0,tempPassword=NULL WHERE id=?',
      [await bcrypt.hash(b.newPassword, 12), u.id],
    );
    return { success: true };
  }
  async catalog() {
    const [types, amenities, regions, communes] = await Promise.all([
      this.db.query('SELECT * FROM property_types ORDER BY name'),
      this.db.query('SELECT * FROM amenities ORDER BY name'),
      this.db.query('SELECT * FROM estate_regions ORDER BY id'),
      this.db.query('SELECT * FROM estate_communes ORDER BY name'),
    ]);
    return { types, amenities, regions, communes };
  }
  async settings() {
    const [row] = await this.db.query(
      'SELECT * FROM estate_settings WHERE id=1',
    );
    const design = readDesign(row?.design_json);
    const { design_json, ...publicSettings } = row || {};
    return {
      ...publicSettings,
      design_version: 10,
      design_ready:
        !!row &&
        Object.hasOwn(row, 'design_json') &&
        Object.hasOwn(row, 'design_revision'),
      design_revision: Number(row?.design_revision || 1),
      design: {
        ...design,
        logo_url: design.logo_media_id
          ? this.mediaUrl(design.logo_media_id)
          : null,
        hero_url: design.hero_media_id
          ? this.mediaUrl(design.hero_media_id)
          : null,
        hero_slides: design.hero_slides.map((s) => ({
          ...s,
          url: this.mediaUrl(s.media_id),
        })),
      },
    };
  }
  async saveDesign(u: Actor, b: any) {
    admin(u);
    const design = validateDesign(b.design);
    await this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        'SELECT * FROM estate_settings WHERE id=1 FOR UPDATE',
      );
      if (
        !row ||
        !Object.hasOwn(row, 'design_json') ||
        !Object.hasOwn(row, 'design_revision')
      )
        throw new ServiceUnavailableException(
          'Primero ejecuta database/004_diseno_sitio.sql en la BD propiedades.',
        );
      if (b.revision !== Number(row.design_revision))
        throw new ConflictException(
          'Otra sesión modificó el diseño. Recarga el diseño guardado antes de continuar.',
        );
      const previousDesign = readDesign(row.design_json);
      for (const id of designMediaIds(design)) {
        const [media] = await tx.query(
          'SELECT owner_id FROM estate_media WHERE id=? FOR UPDATE',
          [id],
        );
        if (
          !media ||
          (media.owner_id !== u.id &&
            !designMediaIds(previousDesign).includes(id))
        )
          throw new ForbiddenException(
            'Selecciona imágenes de tu biblioteca de administrador.',
          );
      }
      await tx.query(
        'UPDATE estate_settings SET design_json=?,design_revision=design_revision+1 WHERE id=1',
        [JSON.stringify(design)],
      );
    });
    return this.settings();
  }
  async saveSettings(u: Actor, b: any) {
    admin(u);
    await this.db.query(
      'UPDATE estate_settings SET site_name=?,tagline=?,contact_email=?,about_text=?,homepage_title=?,index_enabled=? WHERE id=1',
      [
        text(b.site_name, 100) || 'Propiedades',
        text(b.tagline, 200),
        b.contact_email ? email(b.contact_email) : null,
        text(b.about_text, 10000),
        text(b.homepage_title, 180) ||
          'Un nuevo lugar para tu próxima historia.',
        b.index_enabled === true || b.index_enabled === 1 ? 1 : 0,
      ],
    );
    return this.settings();
  }
  async saveCatalog(u: Actor, b: any) {
    admin(u);
    const group = choice(b.group, [
      'types',
      'amenities',
      'regions',
      'communes',
    ]);
    const name = text(b.name, 100);
    if (!name) throw new BadRequestException('Falta el nombre.');
    if (group === 'types' || group === 'amenities') {
      const id = slugify(text(b.id, 40) || name);
      if (!id || id.length > (group === 'types' ? 30 : 40))
        throw new BadRequestException('Código inválido.');
      await this.db.query(
        `INSERT INTO ${group === 'types' ? 'property_types' : 'amenities'}(id,name,active) VALUES (?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name),active=VALUES(active)`,
        [id, name, b.active === false ? 0 : 1],
      );
    } else if (group === 'regions') {
      const id = integer(b.id, 999);
      if (!id)
        throw new BadRequestException('Falta el código numérico de región.');
      await this.db.query(
        'INSERT INTO estate_regions(id,name,code) VALUES (?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)',
        [id, name, text(b.code, 10) || String(id)],
      );
    } else {
      const regionId = integer(b.region_id, 999);
      const [region] = await this.db.query(
        'SELECT id FROM estate_regions WHERE id=?',
        [regionId],
      );
      if (!region) throw new BadRequestException('Región inválida.');
      await this.db.query(
        'INSERT INTO estate_communes(region_id,name) VALUES (?,?) ON DUPLICATE KEY UPDATE name=VALUES(name)',
        [regionId, name],
      );
    }
    return this.catalog();
  }
  async advertiser(u: Actor) {
    const [a] = await this.db.query(
      'SELECT * FROM advertisers WHERE user_id=?',
      [u.id],
    );
    return a || null;
  }
  async saveAdvertiser(u: Actor, b: any) {
    const name = text(b.display_name, 160);
    if (!name) throw new BadRequestException('Falta el nombre público.');
    const [identity] = await this.db.query<{ profile_kind: string }[]>(
      'SELECT profile_kind FROM estate_profile_identity WHERE user_id=?',
      [u.id],
    );
    const kind = identity
      ? identity.profile_kind === 'company'
        ? 'agency'
        : identity.profile_kind === 'agent'
          ? 'broker'
          : 'owner'
      : choice(b.kind, ['owner', 'broker', 'agency'], 'owner');
    let a = await this.advertiser(u);
    if (!a) {
      const id = randomUUID(),
        slug = `${slugify(name).slice(0, 140) || 'anunciante'}-${id.slice(0, 8)}`;
      await this.db.query(
        'INSERT INTO advertisers(id,user_id,slug,display_name,kind,status) VALUES (?,?,?,?,?,?)',
        [id, u.id, slug, name, kind, isAdmin(u) ? 'approved' : 'pending'],
      );
      a = await this.advertiser(u);
    }
    const phone = text(b.phone, 40),
      whatsapp = text(b.whatsapp, 40);
    if ([phone, whatsapp].some((v) => v && !/^[+\d ()-]{6,40}$/.test(v)))
      throw new BadRequestException('Teléfono inválido.');
    let logo: string | null = null;
    if (b.logo_media_id) {
      const [m] = await this.db.query(
        'SELECT id FROM estate_media WHERE id=? AND owner_id=?',
        [uuid(b.logo_media_id), u.id],
      );
      if (!m) throw new ForbiddenException('Logo ajeno.');
      logo = m.id;
    }
    await this.db.query(
      'UPDATE advertisers SET display_name=?,kind=?,description=?,phone=?,whatsapp=?,public_email=?,legal_name=?,tax_id=?,logo_media_id=? WHERE id=?',
      [
        name,
        kind,
        text(b.description, 4000),
        phone || null,
        whatsapp || null,
        b.public_email ? email(b.public_email) : null,
        text(b.legal_name, 180) || null,
        text(b.tax_id, 30) || null,
        logo,
        a.id,
      ],
    );
    return this.advertiser(u);
  }
  async advertisers(u?: Actor) {
    if (u) admin(u);
    return this.db.query(
      u
        ? 'SELECT a.*,u.email account_email FROM advertisers a JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id ORDER BY a.created_at DESC'
        : "SELECT a.id,a.slug,a.display_name,a.kind,a.description,a.phone,a.whatsapp,a.public_email,a.logo_media_id FROM advertisers a JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id AND u.isActive=1 WHERE a.status='approved' ORDER BY a.display_name",
    );
  }
  async publicAdvertiser(slug: string) {
    const [a] = await this.db.query(
      "SELECT a.* FROM advertisers a JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id AND u.isActive=1 WHERE a.slug=? AND a.status='approved'",
      [text(slug, 180)],
    );
    if (!a) throw new NotFoundException('Anunciante no disponible.');
    const { row } = await this.brokerSiteRecord(a.id);
    return {
      ...Object.fromEntries(
        [
          'id',
          'slug',
          'display_name',
          'kind',
          'description',
          'phone',
          'whatsapp',
          'public_email',
          'logo_media_id',
        ].map((key) => [key, a[key]]),
      ),
      site: this.brokerSiteDesign(a, row),
    };
  }
  private async brokerSiteRecord(
    id: string,
    manager: EntityManager | DataSource = this.db,
  ) {
    try {
      const [row] = await manager.query(
        'SELECT * FROM advertiser_sites WHERE advertiser_id=?',
        [id],
      );
      return { ready: true, row };
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return { ready: false, row: null };
      throw e;
    }
  }
  private brokerSiteDesign(a: any, row: any, actor?: Actor) {
    const design = readBrokerDesign(row?.design_json, a);
    return {
      ...design,
      logo_url: design.logo_media_id
        ? this.mediaUrl(design.logo_media_id, actor)
        : null,
      hero_url: design.hero_media_id
        ? this.mediaUrl(design.hero_media_id, actor)
        : null,
      hero_slides: design.hero_slides.map((s) => ({
        ...s,
        url: this.mediaUrl(s.media_id, actor),
      })),
    };
  }
  async myBrokerSite(u: Actor) {
    const a = await this.advertiser(u);
    if (!a)
      throw new BadRequestException(
        'Primero completa tu perfil de anunciante.',
      );
    const { ready, row } = await this.brokerSiteRecord(a.id);
    const design = this.brokerSiteDesign(a, row, u);
    return {
      site_name: a.display_name,
      design_version: 10,
      homepage_title: design.hero_title,
      advertiser: { id: a.id, slug: a.slug, status: a.status },
      profile_contact: {
        phone: a.phone || '',
        whatsapp: a.whatsapp || '',
        email: a.public_email || '',
      },
      design_ready: ready,
      design_revision: Number(row?.revision || 0),
      design,
    };
  }
  async saveBrokerSite(u: Actor, b: any) {
    const design = validateBrokerDesign(b.design);
    await this.db.transaction(async (tx) => {
      const [a] = await tx.query(
        'SELECT * FROM advertisers WHERE user_id=? FOR UPDATE',
        [u.id],
      );
      if (!a)
        throw new ForbiddenException(
          'Primero completa tu perfil de anunciante.',
        );
      const { ready, row } = await this.brokerSiteRecord(a.id, tx);
      if (!ready)
        throw new ServiceUnavailableException(
          'Primero ejecuta database/005_sitios_corredores.sql en la BD propiedades.',
        );
      if (b.revision !== Number(row?.revision || 0))
        throw new ConflictException(
          'Otra sesión modificó tu sitio. Descarta los cambios para cargar la última versión.',
        );
      for (const id of designMediaIds(design)) {
        const [m] = await tx.query(
          'SELECT owner_id FROM estate_media WHERE id=? FOR UPDATE',
          [id],
        );
        if (!m || m.owner_id !== u.id)
          throw new ForbiddenException(
            'Selecciona imágenes de tu propia biblioteca.',
          );
      }
      const values = [
        JSON.stringify(design),
        design.logo_media_id,
        design.hero_media_id,
        a.id,
      ];
      if (row)
        await tx.query(
          'UPDATE advertiser_sites SET design_json=?,logo_media_id=?,hero_media_id=?,revision=revision+1 WHERE advertiser_id=?',
          values,
        );
      else
        await tx.query(
          'INSERT INTO advertiser_sites(design_json,logo_media_id,hero_media_id,advertiser_id) VALUES (?,?,?,?)',
          values,
        );
    });
    return this.myBrokerSite(u);
  }
  private async brokerMediaUsage(
    id: string,
    onlyPublic = false,
    manager: EntityManager | DataSource = this.db,
  ) {
    try {
      const [result] = await manager.query(
        onlyPublic
          ? "SELECT COUNT(*) n FROM advertiser_sites s JOIN advertisers a ON a.id=s.advertiser_id JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id WHERE (s.logo_media_id=? OR s.hero_media_id=? OR JSON_CONTAINS(CASE WHEN JSON_VALID(s.design_json) THEN JSON_EXTRACT(s.design_json,'$.hero_slides[*].media_id') ELSE JSON_ARRAY() END,JSON_QUOTE(?))) AND a.status='approved' AND u.isActive=1"
          : "SELECT COUNT(*) n FROM advertiser_sites WHERE logo_media_id=? OR hero_media_id=? OR JSON_CONTAINS(CASE WHEN JSON_VALID(design_json) THEN JSON_EXTRACT(design_json,'$.hero_slides[*].media_id') ELSE JSON_ARRAY() END,JSON_QUOTE(?))",
        [id, id, id],
      );
      return Number(result.n) > 0;
    } catch (e) {
      if (e.code === 'ER_NO_SUCH_TABLE') return false;
      throw e;
    }
  }
  async moderateAdvertiser(u: Actor, id: string, b: any) {
    admin(u);
    const status = choice(b.status, ['pending', 'approved', 'suspended']);
    await this.db.query('UPDATE advertisers SET status=? WHERE id=?', [
      status,
      uuid(id),
    ]);
    if (status === 'approved')
      await this.db.query(
        "UPDATE users u JOIN advertisers a ON a.user_id=CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci SET u.role='vendor' WHERE a.id=? AND u.role='customer'",
        [id],
      );
    return { success: true };
  }
  async list(q: any, u?: Actor) {
    const params: any[] = [],
      where: string[] = [];
    if (!u)
      where.push("p.publication_status='published'", "a.status='approved'");
    else if (!isAdmin(u)) {
      if (!u.advertiser_id) return { items: [], total: 0, page: 1, pages: 0 };
      where.push('p.advertiser_id=?');
      params.push(u.advertiser_id);
    }
    if (q.status && u) {
      where.push('p.publication_status=?');
      params.push(
        choice(q.status, [
          'draft',
          'pending_review',
          'published',
          'paused',
          'rejected',
          'archived',
        ]),
      );
    }
    const filters = propertyFilters(q);
    where.push(...filters.where);
    params.push(...filters.params);
    const sorts: Record<string, string> = {
      recent: 'p.featured DESC,p.created_at DESC,p.id',
      newest: 'COALESCE(p.published_at,p.created_at) DESC,p.id',
      oldest: 'p.created_at ASC,p.id',
      price_asc: 'p.price_amount ASC,p.id',
      price_desc: 'p.price_amount DESC,p.id',
    };
    const sort = Object.hasOwn(sorts, text(q.sort, 20))
      ? sorts[text(q.sort, 20)]
      : sorts.recent;
    if (
      String(q.sort || '').startsWith('price_') &&
      !['CLP', 'UF'].includes(q.price_unit)
    )
      throw new BadRequestException('Ordena precios dentro de CLP o UF.');
    const page = integer(q.page || 1, 100000) || 1,
      limit = Math.min(integer(q.limit || 12, 48) || 12, 48);
    const suffix = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [count] = await this.db.query(
      'SELECT COUNT(*) total FROM (' + selection + suffix + ') matched',
      params,
    );
    const rows = await this.db.query(
      selection + suffix + ` ORDER BY ${sort} LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit],
    );
    const items = await Promise.all(rows.map((r) => this.hydrate(r, u)));
    // Workspace insights are private and bounded to this already-authorized page.
    if (u && q.insights === '1' && items.length) {
      const ids = items.map((item) => item.id);
      const [videoTable] = await this.db.query<{ n: number }[]>(
        "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='property_videos'",
      );
      const hasVideos = Number(videoTable.n) === 1;
      const metrics = await this.db.query<
        {
          id: string;
          favorites: number;
          inquiries: number;
          new_inquiries: number;
          video_count: number | null;
          published_videos: number | null;
        }[]
      >(
        `SELECT p.id,
        (SELECT COUNT(*) FROM property_favorites f WHERE f.property_id=p.id) favorites,
        (SELECT COUNT(*) FROM property_inquiries i WHERE i.property_id=p.id) inquiries,
        (SELECT COUNT(*) FROM property_inquiries i WHERE i.property_id=p.id AND i.status='new') new_inquiries,
        ${hasVideos ? "(SELECT COUNT(*) FROM property_videos v WHERE v.property_id=p.id AND v.status<>'archived')" : 'NULL'} video_count,
        ${hasVideos ? "(SELECT COUNT(*) FROM property_videos v WHERE v.property_id=p.id AND v.status='published')" : 'NULL'} published_videos
        FROM properties p WHERE p.id IN (${ids.map(() => '?').join(',')})`,
        ids,
      );
      const byId = new Map(metrics.map((metric) => [metric.id, metric]));
      for (const item of items) {
        const metric = byId.get(item.id);
        item.insights = metric
          ? {
              views: Number(item.view_count || 0),
              favorites: Number(metric.favorites),
              inquiries: Number(metric.inquiries),
              new_inquiries: Number(metric.new_inquiries),
              video_count: hasVideos ? Number(metric.video_count) : null,
              published_videos: hasVideos
                ? Number(metric.published_videos)
                : null,
            }
          : null;
      }
    }
    return {
      items,
      total: Number(count.total),
      page,
      pages: Math.ceil(Number(count.total) / limit),
    };
  }
  async get(identifier: string, u?: Actor) {
    const [row] = await this.db.query(
      selection + ' WHERE (p.id=? OR p.slug=?)',
      [text(identifier, 220), text(identifier, 220)],
    );
    if (!row) throw new NotFoundException('Propiedad no encontrada.');
    if (u) ownership(u, row.advertiser_id);
    else {
      const [a] = await this.db.query(
        'SELECT status FROM advertisers WHERE id=?',
        [row.advertiser_id],
      );
      if (row.publication_status !== 'published' || a.status !== 'approved')
        throw new NotFoundException('La publicación no está disponible.');
    }
    return this.hydrate(row, u);
  }
  private async hydrate(row: any, u?: Actor) {
    const result: any = u
      ? { ...row }
      : Object.fromEntries(publicFields.map((k) => [k, row[k]]));
    result.is_demo = row.advertiser_id === DEMO_ADVERTISER_ID;
    if (row.advertiser_id === '5e61d025-b6a3-4d22-ab17-7ed8ef989c4a') {
      const [origin] = await this.db.query<{ url: string; name: string }[]>(
        'SELECT i.url,s.name FROM estate_import_sync_items si JOIN estate_import_items i ON i.id=si.item_id JOIN estate_import_sources s ON s.id=i.source_id WHERE si.property_id=?',
        [row.id],
      );
      if (origin && origin.url.startsWith('https://lacasadejuana.cl/'))
        result.import_origin = { name: origin.name, url: origin.url };
    }
    result.advertiser = {
      id: row.advertiser_id,
      name: row.display_name,
      slug: row.advertiser_slug,
      phone: row.phone,
      whatsapp: row.whatsapp,
      email: row.public_email,
    };
    result.amenities = await this.db.query(
      'SELECT a.id,a.name FROM amenities a JOIN property_amenities pa ON pa.amenity_id=a.id WHERE pa.property_id=?',
      [row.id],
    );
    const media = await this.db.query(
      'SELECT pm.media_id id,pm.alt_text,pm.sort_order,m.name FROM property_media pm JOIN estate_media m ON m.id=pm.media_id WHERE pm.property_id=? ORDER BY pm.sort_order,pm.media_id',
      [row.id],
    );
    result.media = media.map((m) => ({ ...m, url: this.mediaUrl(m.id, u) }));
    if (u || row.show_exact_address) {
      const [location] = await this.db.query(
        'SELECT address,latitude,longitude FROM property_private_locations WHERE property_id=?',
        [row.id],
      );
      result.location = location || {};
    } else result.location = null;
    return result;
  }
  private publisher(u: Actor) {
    if (!u.advertiser_id)
      throw new BadRequestException(
        'Completa tu perfil de anunciante antes de publicar.',
      );
    if (u.advertiser_status === 'suspended')
      throw new ForbiddenException('Tu cuenta de anunciante está suspendida.');
    return u.advertiser_id;
  }
  async saveProperty(
    u: Actor,
    b: any,
    id?: string,
    transaction?: EntityManager,
  ) {
    const advertiserId = id
      ? undefined
      : isAdmin(u) && b.advertiser_id
        ? uuid(b.advertiser_id)
        : this.publisher(u);
    const save = async (manager: EntityManager) => {
      const draftId = !id && b.editor_draft_id ? uuid(b.editor_draft_id) : null;
      if (draftId) {
        await manager.query('SELECT id FROM users WHERE id=? FOR UPDATE', [
          u.id,
        ]);
        const [draft] = await manager.query<
          {
            user_id: string;
            property_id: string | null;
            revision: number;
            discarded_at: string | null;
          }[]
        >(
          'SELECT user_id,property_id,revision,discarded_at FROM estate_property_editor_drafts WHERE id=? FOR UPDATE',
          [draftId],
        );
        if (draft && draft.user_id !== u.id)
          throw new NotFoundException('Borrador no encontrado.');
        if (draft?.property_id) {
          const [existing] = await manager.query<{ advertiser_id: string }[]>(
            'SELECT advertiser_id FROM properties WHERE id=?',
            [draft.property_id],
          );
          if (!existing)
            throw new NotFoundException('La propiedad ya no está disponible.');
          ownership(u, existing.advertiser_id);
          return { id: draft.property_id };
        }
        if (
          draft?.discarded_at ||
          !Number.isSafeInteger(b.editor_draft_revision) ||
          Number(b.editor_draft_revision) !== Number(draft?.revision || 0)
        )
          throw new ConflictException(
            'El borrador cambió. Recupéralo antes de guardar la propiedad.',
          );
        if (!draft)
          await manager.query(
            'INSERT INTO estate_property_editor_drafts(id,user_id,payload_json) VALUES (?,?,?)',
            [
              draftId,
              u.id,
              JSON.stringify({ form: {}, images: [], amenities: [] }),
            ],
          );
      }
      if (!id && !isAdmin(u)) {
        await manager.query('SELECT id FROM users WHERE id=? FOR UPDATE', [
          u.id,
        ]);
        const plan = await this.membership(u.id, manager);
        const [used] = await manager.query(
          'SELECT COUNT(*) n FROM properties WHERE advertiser_id=?',
          [advertiserId],
        );
        if (Number(used.n) >= plan.properties)
          throw new ForbiddenException(
            `Alcanzaste el límite de propiedades del plan ${plan.name} (${plan.properties}).`,
          );
      }
      let row: any;
      if (id) {
        [row] = await manager.query(
          'SELECT * FROM properties WHERE id=? FOR UPDATE',
          [uuid(id)],
        );
        if (!row) throw new NotFoundException();
        ownership(u, row.advertiser_id);
        if (!isAdmin(u) && u.advertiser_status === 'suspended')
          throw new ForbiddenException();
      }
      if (row) {
        if (b.revision !== undefined && Number(b.revision) !== row.revision)
          throw new ConflictException(
            'La publicación cambió. Recarga antes de guardar para no sobrescribir otra edición.',
          );
        const [location] = await manager.query(
          'SELECT address,latitude,longitude FROM property_private_locations WHERE property_id=?',
          [id],
        );
        const savedMedia =
          b.media_ids === undefined
            ? (
                await manager.query(
                  'SELECT media_id FROM property_media WHERE property_id=? ORDER BY sort_order',
                  [id],
                )
              ).map((m) => m.media_id)
            : b.media_ids;
        const savedAmenities =
          b.amenity_ids === undefined
            ? (
                await manager.query(
                  'SELECT amenity_id FROM property_amenities WHERE property_id=?',
                  [id],
                )
              ).map((a) => a.amenity_id)
            : b.amenity_ids;
        b = {
          ...row,
          ...(location || {}),
          ...b,
          media_ids: savedMedia,
          amenity_ids: savedAmenities,
        };
      }
      const typeId = text(b.type_id, 30) || 'house';
      const [propertyType] = await manager.query(
        'SELECT id FROM property_types WHERE id=? AND active=1',
        [typeId],
      );
      if (!propertyType)
        throw new BadRequestException('Tipo de propiedad no disponible.');
      if (!id) {
        const [a] = await manager.query(
          'SELECT id FROM advertisers WHERE id=?',
          [advertiserId],
        );
        if (!a) throw new BadRequestException('Anunciante inexistente.');
      }
      const data: any = {
        title: text(b.title, 180),
        summary: text(b.summary, 400) || null,
        description: text(b.description, 30000),
        type_id: typeId,
        operation_type: choice(b.operation_type, ['sale', 'rent'], 'sale'),
        price_unit: choice(b.price_unit, ['CLP', 'UF'], 'CLP'),
        region_id: integer(b.region_id, 999),
        commune_id: integer(b.commune_id, 99999),
        neighborhood: text(b.neighborhood, 120) || null,
        show_exact_address:
          b.show_exact_address === true || b.show_exact_address === 1 ? 1 : 0,
        condition_type: choice(
          b.condition_type,
          ['new', 'used', 'renovated', 'project', 'unknown'],
          'unknown',
        ),
        expense_unit: choice(b.expense_unit, ['CLP', 'UF'], 'CLP'),
        contributions_period: choice(
          b.contributions_period,
          ['monthly', 'quarterly', 'yearly'],
          'quarterly',
        ),
      };
      for (const f of decimalFields)
        data[f] =
          ['common_expenses', 'contributions'].includes(f) &&
          /^0(?:\.0+)?$/.test(String(b[f]))
            ? '0'
            : decimal(b[f], f);
      for (const f of numericFields) {
        if (
          f === 'floor_number' &&
          b[f] !== '' &&
          b[f] !== null &&
          b[f] !== undefined
        ) {
          if (
            !/^-?\d+$/.test(String(b[f])) ||
            Number(b[f]) < -20 ||
            Number(b[f]) > 200
          )
            throw new BadRequestException('Piso de la unidad fuera de rango.');
          data[f] = Number(b[f]);
        } else
          data[f] = integer(
            b[f],
            f === 'construction_year' ? new Date().getUTCFullYear() + 10 : 1000,
          );
      }
      if (
        data.price_unit === 'CLP' &&
        data.price_amount &&
        /\.[0-9]*[1-9]/.test(data.price_amount)
      )
        throw new BadRequestException(
          'El precio en CLP debe expresarse en pesos enteros.',
        );
      if (data.construction_year !== null && data.construction_year < 1800)
        throw new BadRequestException('Año de construcción inválido.');
      if (data.commune_id) {
        const [commune] = await manager.query(
          'SELECT id FROM estate_communes WHERE id=? AND region_id=?',
          [data.commune_id, data.region_id],
        );
        if (!commune)
          throw new BadRequestException(
            'Selecciona una comuna perteneciente a la región.',
          );
      }
      if (['plot', 'land'].includes(data.type_id)) {
        for (const f of [
          'bedrooms',
          'bathrooms',
          'floors',
          'floor_number',
          'built_area',
          'usable_area',
        ])
          data[f] = null;
      }
      if (!row) {
        id = randomUUID();
        const code = 'P-' + id.slice(0, 8).toUpperCase();
        await manager.query(
          'INSERT INTO properties(id,advertiser_id,created_by,code,slug,title,description) VALUES (?,?,?,?,?,?,?)',
          [
            id,
            advertiserId,
            u.id,
            code,
            `${slugify(data.title).slice(0, 150) || 'propiedad'}-${id.slice(0, 8)}`,
            data.title,
            data.description,
          ],
        );
        row = { publication_status: 'draft' };
      }
      const directEditing =
        !isAdmin(u) &&
        (await this.publicationPermissions?.allowed(u.id, manager)) === true;
      const next = ['published', 'pending_review'].includes(
        row.publication_status,
      )
        ? directEditing
          ? 'paused'
          : 'pending_review'
        : row.publication_status;
      await manager.query(
        `UPDATE properties SET ${Object.keys(data)
          .map((k) => `${k}=?`)
          .join(
            ',',
          )},publication_status=?,revision=revision+1,updated_at=UTC_TIMESTAMP() WHERE id=?`,
        [...Object.values(data), next, id],
      );
      const address = text(b.address ?? b.location?.address, 255) || null;
      let lat: any = null,
        lng: any = null;
      if (
        b.latitude !== '' &&
        b.latitude !== null &&
        b.latitude !== undefined
      ) {
        if (
          b.longitude === '' ||
          b.longitude === null ||
          b.longitude === undefined
        )
          throw new BadRequestException(
            'Completa ambas coordenadas o deja ambas vacías.',
          );
        lat = Number(b.latitude);
        lng = Number(b.longitude);
        if (
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          Math.abs(lat) > 90 ||
          Math.abs(lng) > 180
        )
          throw new BadRequestException('Coordenadas inválidas.');
      }
      await manager.query(
        'INSERT INTO property_private_locations(property_id,address,latitude,longitude) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE address=VALUES(address),latitude=VALUES(latitude),longitude=VALUES(longitude)',
        [id, address, lat, lng],
      );
      const amenities = Array.isArray(b.amenity_ids)
        ? [...new Set(b.amenity_ids.map((v) => text(v, 40)))].slice(0, 30)
        : [];
      for (const aid of amenities) {
        const [a] = await manager.query(
          'SELECT id FROM amenities WHERE id=? AND active=1',
          [aid],
        );
        if (!a) throw new BadRequestException('Característica inválida.');
      }
      await manager.query(
        'DELETE FROM property_amenities WHERE property_id=?',
        [id],
      );
      for (const aid of amenities)
        await manager.query(
          'INSERT INTO property_amenities(property_id,amenity_id) VALUES (?,?)',
          [id, aid],
        );
      const images = Array.isArray(b.media_ids)
        ? [...new Set(b.media_ids.map((v) => uuid(v)))]
        : [];
      if (images.length > 20)
        throw new BadRequestException('Máximo 20 fotografías.');
      for (const mid of images) {
        const [m] = await manager.query(
          'SELECT owner_id FROM estate_media WHERE id=?',
          [mid],
        );
        if (!m || (!isAdmin(u) && m.owner_id !== u.id))
          throw new ForbiddenException('Imagen ajena o inexistente.');
      }
      await manager.query('DELETE FROM property_media WHERE property_id=?', [
        id,
      ]);
      for (let i = 0; i < images.length; i++)
        await manager.query(
          'INSERT INTO property_media(property_id,media_id,sort_order,alt_text) VALUES (?,?,?,?)',
          [id, images[i], i, data.title || 'Fotografía de la propiedad'],
        );
      if (next !== row.publication_status)
        await this.history(
          manager,
          id!,
          u.id,
          row.publication_status,
          next,
          next === 'paused'
            ? 'Edición guardada. Pendiente de publicación directa por su propietario.'
            : 'Edición enviada nuevamente a revisión.',
        );
      if (draftId)
        await manager.query(
          'UPDATE estate_property_editor_drafts SET property_id=?,revision=revision+1,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND user_id=?',
          [id, draftId, u.id],
        );
      return { id };
    };
    return transaction ? save(transaction) : this.db.transaction(save);
  }
  private async history(
    m: EntityManager,
    id: string,
    actor: string,
    previous: string,
    next: string,
    note: string,
  ) {
    await m.query(
      'INSERT INTO property_status_history(id,property_id,actor_id,previous_status,next_status,note) VALUES (?,?,?,?,?,?)',
      [randomUUID(), id, actor, previous, next, note || null],
    );
    if (next === 'pending_review' && previous !== next)
      await this.reviewMail?.enqueue(m, id);
  }
  async setStatus(u: Actor, id: string, b: any) {
    return this.db.transaction(async (m) => {
      const [p] = await m.query(
        'SELECT p.*,a.status advertiser_status FROM properties p JOIN advertisers a ON a.id=p.advertiser_id WHERE p.id=? FOR UPDATE',
        [uuid(id)],
      );
      if (!p) throw new NotFoundException();
      ownership(u, p.advertiser_id);
      if (b.revision !== undefined && Number(b.revision) !== p.revision)
        throw new ConflictException(
          'La publicación cambió. Recarga la lista antes de revisarla.',
        );
      if (!isAdmin(u) && u.advertiser_status === 'suspended')
        throw new ForbiddenException();
      let next = choice(b.status, [
        'draft',
        'pending_review',
        'published',
        'paused',
        'rejected',
        'archived',
      ]);
      const direct =
        !isAdmin(u) &&
        (await this.publicationPermissions?.allowed(u.id, m)) === true;
      if (direct && next === 'pending_review') next = 'published';
      if (
        !(
          direct &&
          next === 'published' &&
          ['draft', 'pending_review', 'paused', 'rejected'].includes(
            p.publication_status,
          )
        )
      )
        transition(p.publication_status, next, u);
      if (['pending_review', 'published'].includes(next)) {
        const [media] = await m.query(
          'SELECT COUNT(*) n FROM property_media WHERE property_id=?',
          [id],
        );
        if (
          p.title.length < 8 ||
          p.description.length < 40 ||
          !p.price_amount ||
          !p.commune_id ||
          !Number(media.n)
        )
          throw new BadRequestException(
            'Completa título (8 caracteres), descripción (40), precio, ubicación y al menos una imagen.',
          );
        if (
          ['house', 'apartment'].includes(p.type_id) &&
          (!p.built_area || p.bedrooms === null || p.bathrooms === null)
        )
          throw new BadRequestException(
            'Completa superficie construida, dormitorios y baños.',
          );
        if (['plot', 'land', 'house'].includes(p.type_id) && !p.land_area)
          throw new BadRequestException('Completa la superficie del terreno.');
        if (p.show_exact_address) {
          const [loc] = await m.query(
            'SELECT address FROM property_private_locations WHERE property_id=?',
            [id],
          );
          if (!loc?.address)
            throw new BadRequestException(
              'Completa la dirección que deseas mostrar.',
            );
        }
        if (next === 'published' && p.advertiser_status !== 'approved')
          throw new BadRequestException('Aprueba primero al anunciante.');
      }
      const reason = text(b.reason, 1000);
      if (next === 'rejected' && !reason)
        throw new BadRequestException('Indica el motivo de rechazo.');
      await m.query(
        "UPDATE properties SET publication_status=?,moderation_reason=?,reviewed_by=?,published_at=IF(?='published',COALESCE(published_at,UTC_TIMESTAMP()),published_at),revision=revision+1,updated_at=UTC_TIMESTAMP() WHERE id=?",
        [next, reason || null, isAdmin(u) ? u.id : null, next, id],
      );
      await this.history(m, id, u.id, p.publication_status, next, reason);
      const videosPublished =
        next === 'published'
          ? (await this.videoPublication?.approve(m, id)) || 0
          : 0;
      return { success: true, videos_published: videosPublished };
    });
  }
  async availability(u: Actor, id: string, b: any) {
    const p = await this.get(id, u);
    const state = choice(b.availability, ['available', 'reserved', 'sold']);
    await this.db.query(
      'UPDATE properties SET availability=?,updated_at=UTC_TIMESTAMP() WHERE id=?',
      [state, p.id],
    );
    await this.history(
      this.db.manager,
      p.id,
      u.id,
      p.availability,
      state,
      'Cambio de disponibilidad',
    );
    return { success: true };
  }
  async feature(u: Actor, id: string, b: any) {
    admin(u);
    await this.db.query('UPDATE properties SET featured=? WHERE id=?', [
      b.featured === true ? 1 : 0,
      uuid(id),
    ]);
    return { success: true };
  }
  async historyFor(u: Actor, id: string) {
    await this.get(id, u);
    return this.db.query(
      'SELECT previous_status,next_status,note,created_at FROM property_status_history WHERE property_id=? ORDER BY created_at DESC',
      [id],
    );
  }
  async view(id: string) {
    await this.get(id);
    await this.db.query(
      'UPDATE properties SET view_count=view_count+1 WHERE id=?',
      [id],
    );
    return { success: true };
  }
  mediaUrl(id: string, u?: Actor) {
    return `/api/media/${id}${u ? '?signature=' + encodeURIComponent(this.jwt.sign({ mid: id, owner: u.id, aud: 'estate-media' }, { expiresIn: '1h' })) : ''}`;
  }
  private avatarCache = new Map<string, { bytes: Buffer; expires: number }>();
  avatarUrl(userId: string, mediaId: string) {
    return '/api/video-profiles/' + userId + '/avatar?v=' + mediaId;
  }
  async profileAvatar(mediaId: string, ownerId: string) {
    const cacheKey = ownerId + ':' + mediaId;
    const cached = this.avatarCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.bytes;
    const [media] = await this.db.query(
      'SELECT content FROM estate_media WHERE id=? AND owner_id=?',
      [mediaId, ownerId],
    );
    if (!media) throw new NotFoundException();
    let source: Buffer = media.content;
    if (!source.length) {
      const [object] = await this.db.query(
        "SELECT object_key,bucket FROM estate_media_objects WHERE media_id=? AND status='ready'",
        [mediaId],
      );
      if (
        !object ||
        !this.images?.enabled ||
        object.bucket !== this.images.config?.bucket
      )
        throw new NotFoundException();
      source = await this.images.readSmallImage(object.object_key);
    }
    const bytes = await sharp(source, { limitInputPixels: 4000000 })
      .rotate()
      .resize(256, 256, { fit: 'cover', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    this.avatarCache.delete(cacheKey);
    this.avatarCache.set(cacheKey, { bytes, expires: Date.now() + 600000 });
    while (this.avatarCache.size > 128)
      this.avatarCache.delete(this.avatarCache.keys().next().value!);
    return bytes;
  }
  async upload(u: Actor, file: any, purpose?: string) {
    if (!file?.buffer || file.size > 8 * 1024 * 1024)
      throw new BadRequestException('Sube JPG, PNG o WebP de hasta 8 MB.');
    const [usage] = await this.db.query(
      'SELECT COUNT(*) n,COALESCE(SUM(size_bytes),0) bytes FROM estate_media WHERE owner_id=?',
      [u.id],
    );
    if (Number(usage.n) >= 200 || Number(usage.bytes) > 150 * 1024 * 1024)
      throw new BadRequestException(
        'Biblioteca llena. Elimina imágenes sin usar.',
      );
    let buffer: Buffer;
    try {
      const image = sharp(file.buffer, { limitInputPixels: 40000000 });
      const meta = await image.metadata();
      if (!['jpeg', 'png', 'webp'].includes(meta.format || ''))
        throw new Error();
      buffer = await image
        .rotate()
        .resize(
          purpose === 'avatar' ? 512 : 1600,
          purpose === 'avatar' ? 512 : 1600,
          {
            fit: purpose === 'avatar' ? 'cover' : 'inside',
            withoutEnlargement: true,
          },
        )
        .webp({ quality: 82 })
        .toBuffer();
    } catch {
      throw new BadRequestException('La imagen no es válida.');
    }
    if (buffer.length > 2 * 1024 * 1024)
      throw new BadRequestException('La imagen procesada supera 2 MB.');
    const id = randomUUID(),
      name = uploadName(file.originalname);
    if (this.images?.enabled) {
      // Fail before creating a remote object when the explicit migration is missing.
      await this.db.query('SELECT media_id FROM estate_media_objects LIMIT 0');
      const key = this.images.objectKey(id),
        digest = createHash('sha256').update(buffer).digest('hex');
      // A durable cleanup record handles timeouts/DB failure without losing the key.
      await this.db.query(
        "INSERT INTO estate_media_objects(media_id,object_key,bucket,size_bytes,sha256,status) VALUES (?,?,?,?,?,'uploading')",
        [id, key, this.images.config!.bucket, buffer.length, digest],
      );
      try {
        await this.images.put(key, buffer);
        await this.db.transaction(async (tx) => {
          await tx.query(
            'INSERT INTO estate_media(id,owner_id,name,content,size_bytes) VALUES (?,?,?,?,?)',
            [id, u.id, name, Buffer.alloc(0), buffer.length],
          );
          await tx.query(
            "UPDATE estate_media_objects SET status='ready' WHERE media_id=?",
            [id],
          );
        });
      } catch (e) {
        const cleanup = await this.db
          .query(
            "UPDATE estate_media_objects SET status='pending_delete' WHERE media_id=? AND status='uploading'",
            [id],
          )
          .catch(() => null);
        // An ambiguous commit can have succeeded. Never remove a ready object or
        // one whose DB state cannot be checked after a connection failure.
        if (Number(cleanup?.affectedRows) !== 1) {
          const saved = await this.db
            .query(
              "SELECT m.id FROM estate_media m JOIN estate_media_objects o ON o.media_id=m.id WHERE m.id=? AND o.status='ready'",
              [id],
            )
            .catch(() => []);
          if (saved.length) return { id, name, url: this.mediaUrl(id, u) };
          throw e;
        }
        try {
          await this.images.remove(key);
          await this.db.query(
            "DELETE FROM estate_media_objects WHERE media_id=? AND status='pending_delete'",
            [id],
          );
        } catch {
          /* Durable pending_delete record can be retried without exposing any image. */
        }
        throw e;
      }
      return { id, name, url: this.mediaUrl(id, u) };
    }
    await this.db.query(
      'INSERT INTO estate_media(id,owner_id,name,content,size_bytes) VALUES (?,?,?,?,?)',
      [id, u.id, name, buffer, buffer.length],
    );
    return { id, name, url: this.mediaUrl(id, u) };
  }
  async library(u: Actor) {
    const rows = await this.db.query(
      'SELECT id,name,size_bytes,created_at FROM estate_media WHERE owner_id=? ORDER BY created_at DESC',
      [u.id],
    );
    return rows.map((m) => ({ ...m, url: this.mediaUrl(m.id, u) }));
  }
  async media(id: string, signature?: string) {
    const [m] = await this.db.query('SELECT * FROM estate_media WHERE id=?', [
      uuid(id),
    ]);
    if (!m) throw new NotFoundException();
    const [pub] = await this.db.query(
      "SELECT 1 FROM property_media pm JOIN properties p ON p.id=pm.property_id JOIN advertisers a ON a.id=p.advertiser_id JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id WHERE pm.media_id=? AND p.publication_status='published' AND a.status='approved' AND u.isActive=1 LIMIT 1",
      [id],
    );
    const [logo] = await this.db.query(
      "SELECT 1 FROM advertisers a JOIN users u ON CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci=a.user_id WHERE a.logo_media_id=? AND a.status='approved' AND u.isActive=1 LIMIT 1",
      [id],
    );
    const site = await this.settings();
    const siteImage = designMediaIds(site.design).includes(id);
    const brokerImage = await this.brokerMediaUsage(id, true);
    if (!pub && !logo && !siteImage && !brokerImage) {
      let payload: any;
      try {
        payload = await this.jwt.verifyAsync(signature || '', {
          audience: 'estate-media',
        });
      } catch {
        throw new NotFoundException();
      }
      const actor = await this.actor(payload.owner);
      if (payload.mid !== id || (!isAdmin(actor) && m.owner_id !== actor.id))
        throw new NotFoundException();
    }
    if (m.content.length === 0) {
      const [object] = await this.db.query(
        "SELECT object_key,bucket FROM estate_media_objects WHERE media_id=? AND status='ready'",
        [id],
      );
      if (!object) throw new NotFoundException();
      if (!this.images?.enabled || object.bucket !== this.images.config?.bucket)
        throw new ServiceUnavailableException(
          'Configura Spaces para abrir esta imagen.',
        );
      return {
        ...m,
        redirect: await this.images.signedRead(object.object_key),
        public: !!pub || !!logo || siteImage || brokerImage,
      };
    }
    return { ...m, public: !!pub || !!logo || siteImage || brokerImage };
  }
  async removeMedia(u: Actor, id: string) {
    uuid(id);
    let objectKey: string | undefined;
    await this.db.transaction(async (tx) => {
      // Same lock order as saveDesign: prevent deletion while an image is published.
      const [settings] = await tx.query(
        'SELECT * FROM estate_settings WHERE id=1 FOR UPDATE',
      );
      const [m] = await tx.query(
        'SELECT owner_id,OCTET_LENGTH(content) stored_bytes FROM estate_media WHERE id=? FOR UPDATE',
        [id],
      );
      if (!m || (!isAdmin(u) && m.owner_id !== u.id))
        throw new ForbiddenException();
      const [used] = await tx.query(
        'SELECT (SELECT COUNT(*) FROM property_media WHERE media_id=?)+(SELECT COUNT(*) FROM advertisers WHERE logo_media_id=?) n',
        [id, id],
      );
      const design = readDesign(settings?.design_json);
      if (
        Number(used.n) ||
        designMediaIds(design).includes(id) ||
        (await this.brokerMediaUsage(id, false, tx))
      )
        throw new ConflictException('La imagen está en uso.');
      const [chatSchema] = await tx.query(
        "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_message_images'",
      );
      if (Number(chatSchema.n)) {
        const [chatImage] = await tx.query(
          'SELECT message_id FROM estate_message_images WHERE media_id=? LIMIT 1',
          [id],
        );
        if (chatImage)
          throw new ConflictException(
            'La imagen pertenece a una conversación y no se puede eliminar de la biblioteca.',
          );
      }
      if (Number(m.stored_bytes) === 0) {
        const [object] = await tx.query(
          "SELECT object_key,bucket FROM estate_media_objects WHERE media_id=? AND status='ready' FOR UPDATE",
          [id],
        );
        if (
          !object ||
          !this.images?.enabled ||
          object.bucket !== this.images.config?.bucket
        )
          throw new ServiceUnavailableException(
            'Configura Spaces antes de eliminar esta imagen.',
          );
        objectKey = object.object_key;
        await tx.query(
          "UPDATE estate_media_objects SET status='pending_delete' WHERE media_id=?",
          [id],
        );
      }
      await tx.query('DELETE FROM estate_media WHERE id=?', [id]);
    });
    if (objectKey) {
      try {
        await this.images!.remove(objectKey);
        await this.db.query(
          "DELETE FROM estate_media_objects WHERE media_id=? AND status='pending_delete'",
          [id],
        );
      } catch {
        return { success: true, cleanup_pending: true };
      }
    }
    return { success: true };
  }
  async favorite(u: Actor, id: string, remove = false) {
    if (remove)
      await this.db.query(
        'DELETE FROM property_favorites WHERE user_id=? AND property_id=?',
        [u.id, uuid(id)],
      );
    else {
      await this.get(id);
      await this.db.query(
        'INSERT IGNORE INTO property_favorites(user_id,property_id) VALUES (?,?)',
        [u.id, uuid(id)],
      );
    }
    return { success: true };
  }
  async favorites(u: Actor) {
    const rows = await this.db.query(
      selection +
        " JOIN property_favorites f ON f.property_id=p.id WHERE f.user_id=? AND p.publication_status='published' AND a.status='approved' ORDER BY f.created_at DESC",
      [u.id],
    );
    return Promise.all(rows.map((r) => this.hydrate(r)));
  }
  async inquiry(id: string, b: any, ip: string) {
    this.throttle(`inquiry:${ip}`, 5, 600000);
    if (b.website) return { success: true };
    const p = await this.get(id);
    if(p.import_origin)throw new BadRequestException('Esta propiedad es de una fuente externa. Consulta o agenda desde el enlace del anuncio original.');
    if (p.is_demo)
      throw new BadRequestException(
        'Esta es una propiedad de ejemplo y no admite consultas ni visitas.',
      );
    if (p.availability === 'sold')
      throw new BadRequestException('Esta propiedad ya fue vendida.');
    const name = text(b.name, 120),
      message = text(b.message, 5000),
      address = email(b.email);
    if (name.length < 2 || message.length < 10 || b.consent !== true)
      throw new BadRequestException(
        'Completa nombre, consulta y consentimiento de contacto.',
      );
    const inquiryId = randomUUID();
    let requested: string | undefined;
    if (b.requested_at) {
      const date = new Date(b.requested_at);
      if (
        !Number.isFinite(date.getTime()) ||
        date.getTime() < Date.now() + 3600000 ||
        date.getTime() > Date.now() + 180 * 86400000
      )
        throw new BadRequestException(
          'Solicita una visita entre una hora y 180 días desde hoy.',
        );
      requested = date.toISOString().slice(0, 19).replace('T', ' ');
    }
    await this.db.transaction(async (m) => {
      await m.query(
        'INSERT INTO property_inquiries(id,property_id,name,email,phone,message,consent_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP())',
        [inquiryId, p.id, name, address, text(b.phone, 40) || null, message],
      );
      if (requested)
        await m.query(
          'INSERT INTO property_visit_requests(id,inquiry_id,requested_at) VALUES (?,?,?)',
          [randomUUID(), inquiryId, requested],
        );
    });
    return {
      success: true,
      message: requested
        ? 'Solicitud enviada. El anunciante debe confirmar la visita.'
        : 'Consulta enviada al anunciante.',
    };
  }
  private async visitBookingsAvailable() {
    const [schema] = await this.db.query<{ n: number }[]>(
      "SELECT COUNT(*) n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='estate_visit_bookings'",
    );
    return !!Number(schema?.n);
  }
  async inquiries(u: Actor) {
    const bookings = await this.visitBookingsAvailable();
    return this.db.query(
      `SELECT i.*,p.title,p.code,p.advertiser_id,v.id visit_id,v.requested_at,v.status visit_status,${bookings ? 'b.id' : 'NULL'} booking_id FROM property_inquiries i JOIN properties p ON p.id=i.property_id LEFT JOIN property_visit_requests v ON v.inquiry_id=i.id ${bookings ? 'LEFT JOIN estate_visit_bookings b ON b.legacy_visit_id=v.id' : ''} ${isAdmin(u) ? '' : 'WHERE p.advertiser_id=?'} ORDER BY i.created_at DESC LIMIT 200`,
      isAdmin(u) ? [] : [u.advertiser_id || ''],
    );
  }
  private async ownInquiry(u: Actor, id: string) {
    const [i] = await this.db.query(
      'SELECT i.*,p.advertiser_id FROM property_inquiries i JOIN properties p ON p.id=i.property_id WHERE i.id=?',
      [uuid(id)],
    );
    if (!i) throw new NotFoundException();
    ownership(u, i.advertiser_id);
    return i;
  }
  async inquiryMessages(u: Actor, id: string) {
    await this.ownInquiry(u, id);
    return this.db.query(
      'SELECT message,created_at,author_id FROM property_inquiry_messages WHERE inquiry_id=? ORDER BY created_at',
      [id],
    );
  }
  async updateInquiry(u: Actor, id: string, b: any) {
    await this.ownInquiry(u, id);
    if (b.visit_status && (await this.visitBookingsAvailable())) {
      const [booking] = await this.db.query(
        'SELECT b.id FROM estate_visit_bookings b JOIN property_visit_requests v ON v.id=b.legacy_visit_id WHERE v.inquiry_id=?',
        [id],
      );
      if (booking)
        throw new BadRequestException('Gestiona esta visita desde la Agenda.');
    }
    if (b.status) {
      const status = choice(b.status, ['new', 'contacted', 'closed']);
      if (this.inquiryWorkflow && (await this.inquiryWorkflow.available()))
        await this.inquiryWorkflow.update(u, id, { stage: status }, false);
      else
        await this.db.query(
          'UPDATE property_inquiries SET status=? WHERE id=?',
          [status, id],
        );
    }
    if (text(b.message, 5000))
      await this.db.query(
        'INSERT INTO property_inquiry_messages(id,inquiry_id,author_id,message) VALUES (?,?,?,?)',
        [randomUUID(), id, u.id, text(b.message, 5000)],
      );
    if (b.visit_status)
      await this.db.query(
        'UPDATE property_visit_requests SET status=?,note=? WHERE inquiry_id=?',
        [
          choice(b.visit_status, [
            'requested',
            'confirmed',
            'cancelled',
            'completed',
          ]),
          text(b.note, 1000) || null,
          id,
        ],
      );
    return { success: true };
  }
  async stats(u: Actor) {
    const clause = isAdmin(u) ? '' : ' WHERE advertiser_id=?',
      params = isAdmin(u) ? [] : [u.advertiser_id || ''];
    const [row] = await this.db.query(
      `SELECT COUNT(*) total,COALESCE(SUM(publication_status='published'),0) published,COALESCE(SUM(publication_status='pending_review'),0) pending,COALESCE(SUM(publication_status='draft'),0) drafts,COALESCE(SUM(publication_status='rejected'),0) rejected,COALESCE(SUM(publication_status='paused'),0) paused,COALESCE(SUM(publication_status='archived'),0) archived,COALESCE(SUM(view_count),0) views,COALESCE(SUM(availability='sold'),0) sold FROM properties${clause}`,
      params,
    );
    const [leads] = await this.db.query(
      "SELECT COUNT(*) total,COALESCE(SUM(i.status='new'),0) new_inquiries FROM property_inquiries i JOIN properties p ON p.id=i.property_id" +
        (isAdmin(u) ? '' : ' WHERE p.advertiser_id=?'),
      params,
    );
    const [likes] = await this.db.query(
      'SELECT COUNT(*) total FROM property_favorites f JOIN properties p ON p.id=f.property_id' +
        (isAdmin(u) ? '' : ' WHERE p.advertiser_id=?'),
      params,
    );
    return {
      ...row,
      inquiries: leads.total,
      new_inquiries: Number(leads.new_inquiries),
      likes: Number(likes.total),
    };
  }
  async users(u: Actor) {
    admin(u);
    const permissions =
      (await this.publicationPermissions?.available()) === true;
    return this.db.query(
      `SELECT u.id,u.email,u.firstName,u.lastName,u.role,u.isActive,u.createdAt,COALESCE(m.plan,'free') membership_plan,pi.profile_kind,${permissions ? 'COALESCE(pp.direct_publication,0)' : '0'} direct_publication FROM users u LEFT JOIN estate_profile_identity pi ON pi.user_id=CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci LEFT JOIN estate_user_memberships m ON m.user_id=CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci ${permissions ? 'LEFT JOIN estate_user_publication_permissions pp ON pp.user_id=CONVERT(u.id USING utf8mb4) COLLATE utf8mb4_unicode_ci' : ''} ORDER BY u.createdAt DESC LIMIT 500`,
    );
  }
  async updateUser(u: Actor, id: string, b: any) {
    admin(u);
    if (b.profile_kind !== undefined) {
      const kind = choice(b.profile_kind, ['person', 'agent', 'company']);
      await this.db.transaction(async (tx) => {
        const [target] = await tx.query<{ id: string }[]>(
          'SELECT id FROM users WHERE id=? FOR UPDATE',
          [uuid(id)],
        );
        if (!target) throw new NotFoundException('Usuario no encontrado.');
        const [identity] = await tx.query<{ user_id: string }[]>(
          'SELECT user_id FROM estate_profile_identity WHERE user_id=?',
          [id],
        );
        if (identity)
          await tx.query(
            'UPDATE estate_profile_identity SET profile_kind=? WHERE user_id=?',
            [kind, id],
          );
        else
          await tx.query(
            'INSERT INTO estate_profile_identity(user_id,profile_kind,username) VALUES (?,?,?)',
            [id, kind, 'u' + id.replace(/-/g, '').slice(0, 29)],
          );
        await tx.query('UPDATE advertisers SET kind=? WHERE user_id=?', [
          kind === 'company' ? 'agency' : kind === 'agent' ? 'broker' : 'owner',
          id,
        ]);
      });
      return { success: true };
    }
    if (b.direct_publication !== undefined) {
      if (!this.publicationPermissions)
        throw new BadRequestException(
          'Permisos de publicación no disponibles.',
        );
      return this.publicationPermissions.set(u, id, b.direct_publication);
    }
    if (b.membership_plan !== undefined) {
      const plan = choice(b.membership_plan, ['free', 'basic', 'pro']);
      await this.db.transaction(async (tx) => {
        const [target] = await tx.query(
          'SELECT id FROM users WHERE id=? FOR UPDATE',
          [uuid(id)],
        );
        if (!target) throw new NotFoundException('Usuario no encontrado.');
        await tx.query(
          'INSERT INTO estate_user_memberships(user_id,plan) VALUES (?,?) ON DUPLICATE KEY UPDATE plan=VALUES(plan)',
          [id, plan],
        );
      });
      return { success: true };
    }
    if (id === u.id)
      throw new BadRequestException(
        'No puedes suspender ni cambiar tu propio rol desde aquí.',
      );
    const role = choice(b.role, ['admin', 'vendor', 'customer']);
    await this.db.query('UPDATE users SET role=?,isActive=? WHERE id=?', [
      role,
      b.isActive === false || b.isActive === 0 ? 0 : 1,
      uuid(id),
    ]);
    return { success: true };
  }
}
