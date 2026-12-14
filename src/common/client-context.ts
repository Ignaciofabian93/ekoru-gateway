import type { IncomingHttpHeaders } from 'node:http';

/**
 * What the calling app says about itself: the headers ekoru-mobile sends with
 * every request, REST and GraphQL, signed in or not (ekoru-mobile
 * `lib/clientContext.ts`). For the logs and the metrics.
 *
 * All of it is client-supplied and unsigned. It labels a request; it never
 * decides what the request may do. Who is signed in comes from the token
 * (`auth/access-token`), the address from `req.ip`.
 *
 * Every value is checked against a narrow pattern and dropped when it doesn't
 * fit, so what ends up in a log line can't break the line or forge another.
 */
export interface ClientContext {
  /** The app's id for this request: a retry after a token renewal keeps it. */
  requestId?: string;
  /** `ekoru-mobile`. */
  client?: string;
  appVersion?: string;
  /** versionCode on Android, CFBundleVersion on iOS. */
  appBuild?: string;
  /** The gateway the build was made for: development, staging, production. */
  environment?: string;
  /** ios, android, web. */
  platform?: string;
  osVersion?: string;
  /** "Apple iPhone 15 Pro", "Google Pixel 8". */
  deviceModel?: string;
  /** IANA name, "America/Santiago". */
  timezone?: string;
  /** ISO 3166-1 alpha-2 of the location the user confirmed in the app. */
  country?: string;
  /** Whether the app believes it is signed in. The token decides. */
  auth?: 'guest' | 'authenticated';
  /** Random per install, kept across sign-out. */
  installId?: string;
  /** Random per app session: a launch, or a return after 30 minutes away. */
  sessionId?: string;
  /** The first, preferred tag of Accept-Language ("es-CL"). */
  language?: string;
}

const ID = /^[A-Za-z0-9-]{8,64}$/;
const TOKEN = /^[A-Za-z0-9._+-]{1,32}$/;
const LOWER_WORD = /^[a-z]{1,16}$/;
const DEVICE = /^[A-Za-z0-9 ,.()+_/-]{1,64}$/;
const TIMEZONE = /^[A-Za-z0-9_+/-]{1,64}$/;
const COUNTRY = /^[A-Z]{2}$/;
const AUTH = /^(guest|authenticated)$/;
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/;

/** Each field: the header it comes from and what a valid value looks like. */
const FIELDS: Record<
  Exclude<keyof ClientContext, 'language'>,
  [string, RegExp]
> = {
  requestId: ['x-request-id', ID],
  client: ['x-ekoru-client', TOKEN],
  appVersion: ['x-ekoru-app-version', TOKEN],
  appBuild: ['x-ekoru-app-build', TOKEN],
  environment: ['x-ekoru-environment', LOWER_WORD],
  platform: ['x-ekoru-platform', LOWER_WORD],
  osVersion: ['x-ekoru-os-version', TOKEN],
  deviceModel: ['x-ekoru-device-model', DEVICE],
  timezone: ['x-ekoru-timezone', TIMEZONE],
  country: ['x-ekoru-country', COUNTRY],
  auth: ['x-ekoru-auth', AUTH],
  installId: ['x-ekoru-install-id', ID],
  sessionId: ['x-ekoru-session-id', ID],
};

/**
 * The headers above, as CORS spells them, so a browser client may send them
 * too. Accept-Language needs no entry: browsers always allow it.
 */
export const CLIENT_CONTEXT_HEADERS = [
  'X-Request-Id',
  'X-Ekoru-Client',
  'X-Ekoru-App-Version',
  'X-Ekoru-App-Build',
  'X-Ekoru-Environment',
  'X-Ekoru-Platform',
  'X-Ekoru-OS-Version',
  'X-Ekoru-Device-Model',
  'X-Ekoru-Timezone',
  'X-Ekoru-Country',
  'X-Ekoru-Auth',
  'X-Ekoru-Install-Id',
  'X-Ekoru-Session-Id',
];

function first(value: string | string[] | undefined): string | undefined {
  return (Array.isArray(value) ? value[0] : value)?.trim();
}

/** Reads what the app sent. Missing or malformed values are left out; never throws. */
export function readClientContext(headers: IncomingHttpHeaders): ClientContext {
  const context: Record<string, string> = {};
  for (const [field, [name, pattern]] of Object.entries(FIELDS)) {
    const value = first(headers[name]);
    if (value && pattern.test(value)) context[field] = value;
  }

  const language = first(headers['accept-language'])
    ?.split(',')[0]
    ?.split(';')[0]
    ?.trim();
  if (language && LANGUAGE_TAG.test(language)) context.language = language;

  return context as ClientContext;
}

/**
 * For a log line: `key=value` pairs of what was sent, quoted where a value has
 * spaces. Easy to search for one install or session across lines.
 */
export function describeClient(context: ClientContext = {}): string {
  const pairs: Array<[string, string | undefined]> = [
    ['client', context.client ?? 'unknown'],
    ['app', context.appVersion],
    ['build', context.appBuild],
    ['env', context.environment],
    ['platform', context.platform],
    ['os', context.osVersion],
    ['device', context.deviceModel],
    ['lang', context.language],
    ['tz', context.timezone],
    ['country', context.country],
    ['app-auth', context.auth],
    ['request', context.requestId],
    ['install', context.installId],
    ['session', context.sessionId],
  ];
  return pairs
    .filter((pair): pair is [string, string] => Boolean(pair[1]))
    .map(([key, value]) =>
      value.includes(' ') ? `${key}="${value}"` : `${key}=${value}`,
    )
    .join(' ');
}

/**
 * Add a client here when it starts sending `X-Ekoru-Client`. Metric labels
 * only take listed values: a client-chosen label would let anyone create new
 * series without end.
 */
const KNOWN_CLIENTS = new Set(['ekoru-mobile']);
const KNOWN_PLATFORMS = new Set(['ios', 'android', 'web']);

function known(value: string | undefined, allowed: Set<string>): string {
  if (!value) return 'unknown';
  return allowed.has(value) ? value : 'other';
}

/** `client` and `platform` labels for the request metrics. */
export function clientLabels(context: ClientContext = {}): {
  client: string;
  platform: string;
} {
  return {
    client: known(context.client, KNOWN_CLIENTS),
    platform: known(context.platform, KNOWN_PLATFORMS),
  };
}
