import * as net from 'node:net';
import { getDatabaseSsl } from './database-ssl';
import { imageSpacesConfig } from './image-spaces';
import { videoSpacesConfig } from './video-spaces';

const inheritedResource =
  /mundobeat|clownfish-app-x3a5k|tiendas-chi|marketplace_music/i;

// Only the SMTP service can temporarily approve its resolved destination.
// This does not enable the other external integrations.
const smtpDestinations = new Map<string, number>();
const importDestinations = new Map<string, number>();
export function allowImportDestination(host: string, address: string) {
  if (host !== 'lacasadejuana.cl')
    throw Error('Destino de importación no aprobado.');
  const keys = [host, address];
  for (const key of keys)
    importDestinations.set(key, (importDestinations.get(key) || 0) + 1);
  return () => {
    for (const key of keys) {
      const n = (importDestinations.get(key) || 1) - 1;
      if (n) importDestinations.set(key, n);
      else importDestinations.delete(key);
    }
  };
}
export function allowSmtpDestination(host: string, port: number) {
  const key = host.toLowerCase() + ':' + port;
  smtpDestinations.set(key, (smtpDestinations.get(key) || 0) + 1);
  return () => {
    const n = (smtpDestinations.get(key) || 1) - 1;
    if (n) smtpDestinations.set(key, n);
    else smtpDestinations.delete(key);
  };
}

function isApprovedSharedDatabase(env: Record<string, any>) {
  return (
    env.PROJECT_ID === 'propiedades' &&
    env.DB_DATABASE === 'propiedades' &&
    typeof env.DB_SHARED_HOST === 'string' &&
    env.DB_SHARED_HOST.length > 0 &&
    env.DB_SHARED_HOST.toLowerCase() === String(env.DB_HOST).toLowerCase() &&
    String(env.DB_HOST).toLowerCase().endsWith('.db.ondigitalocean.com') &&
    typeof env.DB_SHARED_USERNAME === 'string' &&
    env.DB_SHARED_USERNAME.length > 0 &&
    env.DB_SHARED_USERNAME === env.DB_USERNAME &&
    !/^(root|doadmin|CHANGE_ME)$/i.test(env.DB_USERNAME)
  );
}

export function validateProjectEnvironment(env: Record<string, any>) {
  for (const key of [
    'USER_ONBOARDING_ENABLED',
    'GOOGLE_AUTH_ENABLED',
    'SOCIAL_VIDEOS_ENABLED',
    'PROPERTY_DICTATION_ENABLED',
    'IMPORTS_WORKER_ENABLED',
  ])
    if (![undefined, 'true', 'false'].includes(env[key]))
      throw Error(`${key} debe ser true o false.`);
  if (
    env.GOOGLE_AUTH_ENABLED === 'true' &&
    (env.USER_ONBOARDING_ENABLED !== 'true' ||
      !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(
        env.GOOGLE_CLIENT_ID || '',
      ) ||
      !env.GOOGLE_CLIENT_SECRET)
  )
    throw Error(
      'Google exige USER_ONBOARDING_ENABLED=true y credenciales OAuth propias.',
    );
  imageSpacesConfig(env);
  videoSpacesConfig(env);
  if (![undefined, 'true', 'false'].includes(env.PROPERTY_VIDEOS_ENABLED))
    throw Error('PROPERTY_VIDEOS_ENABLED debe ser true o false.');
  if (
    env.NODE_ENV === 'production' &&
    env.PROPERTY_VIDEOS_ENABLED === 'true' &&
    !videoSpacesConfig(env)
  )
    throw Error('Los videos de producción exigen SPACES_VIDEOS_ENABLED=true.');
  if (env.PROJECT_ID !== 'propiedades' || env.DB_DATABASE !== 'propiedades') {
    throw new Error(
      'Este backend exige PROJECT_ID=propiedades y DB_DATABASE=propiedades.',
    );
  }
  if (
    !env.DB_HOST ||
    !env.DB_USERNAME ||
    /^(root|doadmin|CHANGE_ME)$/i.test(env.DB_USERNAME)
  ) {
    throw new Error(
      'Configura el host y el usuario exclusivo de la BD propiedades.',
    );
  }
  if (env.NODE_ENV === 'production' && !env.DB_PASSWORD) {
    throw new Error('DB_PASSWORD es obligatorio en producción.');
  }
  if (
    !env.JWT_SECRET ||
    env.JWT_SECRET.length < 32 ||
    /change|your-secret/i.test(env.JWT_SECRET)
  ) {
    throw new Error(
      'JWT_SECRET debe ser propio y tener al menos 32 caracteres.',
    );
  }
  for (const [key, value] of Object.entries(env)) {
    if (
      ['DB_HOST', 'DB_SHARED_HOST'].includes(key) &&
      isApprovedSharedDatabase(env)
    )
      continue;
    if (
      /^(DB_|SPACES_|BACKEND_URL|API_PUBLIC_URL|FRONTEND_URL|CORS_ORIGINS|MERCADOLIBRE_REDIRECT_URI)/.test(
        key,
      ) &&
      !/PASSWORD|SECRET|KEY/.test(key) &&
      inheritedResource.test(String(value))
    ) {
      throw new Error(`Configuración heredada bloqueada: ${key}`);
    }
  }
  if (isApprovedSharedDatabase(env) && env.DB_SSL !== 'true') {
    throw new Error(
      'El servidor MySQL compartido exige DB_SSL=true y DB_SSL_CA.',
    );
  }
  getDatabaseSsl(env);
  if (
    !['true', 'false', undefined].includes(env.INTEGRATIONS_ENABLED) ||
    !['true', 'false', undefined].includes(env.SCHEDULED_JOBS_ENABLED)
  ) {
    throw new Error(
      'Las opciones de integraciones y tareas deben ser true o false.',
    );
  }
  if (env.ADMIN_RECOVERY_ENABLED === 'true') {
    throw new Error(
      'La recuperación administrativa heredada está deshabilitada en Propiedades.',
    );
  }
  return env;
}

export function assertConnectionAllowed(args: any[], env: Record<string, any>) {
  // Node también entrega argumentos ya normalizados como [options, callback].
  while (Array.isArray(args[0])) args = args[0];
  const options =
    typeof args[0] === 'object'
      ? args[0]
      : {
          port: args[0],
          host: typeof args[1] === 'string' ? args[1] : 'localhost',
        };
  const host = String(options?.host || 'localhost').toLowerCase();
  const isDatabase =
    !options?.path &&
    host === String(env.DB_HOST).toLowerCase() &&
    Number(options?.port) === Number(env.DB_PORT || 3306);
  const spaces = imageSpacesConfig(env) || videoSpacesConfig(env);
  const isImageSpaces =
    spaces &&
    host === spaces.host &&
    Number(options?.port) === 443 &&
    !options?.path;
  if (
    inheritedResource.test(host) &&
    !(isDatabase && isApprovedSharedDatabase(env))
  ) {
    throw new Error('Conexión a infraestructura heredada bloqueada.');
  }
  const isGoogleAuth =
    env.GOOGLE_AUTH_ENABLED === 'true' &&
    env.USER_ONBOARDING_ENABLED === 'true' &&
    ['oauth2.googleapis.com', 'www.googleapis.com'].includes(host) &&
    Number(options?.port) === 443 &&
    !options?.path;
  const isFirebaseMessaging =
    env.PROJECT_ID === 'propiedades' &&
    Boolean(
      env.FIREBASE_SERVICE_ACCOUNT_BASE64 ||
      env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      env.FIREBASE_SERVICE_ACCOUNT_FILE,
    ) &&
    ['oauth2.googleapis.com', 'fcm.googleapis.com'].includes(host) &&
    Number(options?.port) === 443 &&
    !options?.path;
  const isPropertyAI =
    env.PROJECT_ID === 'propiedades' &&
    env.PROPERTY_DICTATION_ENABLED === 'true' &&
    Boolean(env.OPENAI_API_KEY) &&
    host === 'api.openai.com' &&
    Number(options?.port) === 443 &&
    !options?.path;
  const isConfiguredSmtp =
    env.PROJECT_ID === 'propiedades' &&
    !options?.path &&
    smtpDestinations.has(host + ':' + Number(options?.port));
  if (
    env.INTEGRATIONS_ENABLED !== 'true' &&
    !isPropertyAI &&
    !isDatabase &&
    !isImageSpaces &&
    !isGoogleAuth &&
    !isFirebaseMessaging &&
    !isConfiguredSmtp &&
    !(
      env.PROJECT_ID === 'propiedades' &&
      !options?.path &&
      Number(options?.port) === 443 &&
      importDestinations.has(host)
    )
  ) {
    throw new Error('Integraciones externas deshabilitadas en Propiedades.');
  }
}

export function installNetworkIsolation(env: Record<string, any>) {
  const original = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args: any[]) {
    assertConnectionAllowed(args, env);
    return original.apply(this, args as any);
  } as typeof original;
}
