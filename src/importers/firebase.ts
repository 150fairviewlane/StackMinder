// Firebase source: errors from Cloud Functions, Firestore, Auth, App
// Hosting and anything else that writes to the Firebase project's Cloud
// Logging, through the Cloud Logging API with a service account key.
//
// Setup for the person: Firebase console > Project settings > Service
// accounts > Generate new private key (JSON). The service account needs the
// "Logs Viewer" role (roles/logging.viewer) in Google Cloud IAM.
//
// Built from Google's docs:
//   Token: POST https://oauth2.googleapis.com/token
//          grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer, assertion=<RS256 JWT>
//          scope https://www.googleapis.com/auth/logging.read
//   Logs:  POST https://logging.googleapis.com/v2/entries:list
//          { resourceNames: ["projects/ID"], filter, orderBy: "timestamp desc", pageSize }
//          entries: { insertId, timestamp, severity, resource: { type, labels }, textPayload | jsonPayload | protoPayload }
// NEEDS LIVE CHECK with a real project (role and payload shapes).

import crypto from 'node:crypto';
import type { ProdError } from './production.js';

export const googleTokenUrl = () => process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
export const loggingApiBase = () => (process.env.GOOGLE_LOGGING_URL || 'https://logging.googleapis.com').replace(/\/$/, '');

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

/** Parse and check a pasted service account JSON file. Returns a message for the person if it is wrong. */
export function parseServiceAccount(text: string): ServiceAccount | string {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return 'Paste the whole service account JSON file (it starts with { and ends with }).';
  }
  if (j?.type !== 'service_account' || !j.client_email || !j.private_key || !j.project_id) {
    return 'That is not a service account key. In Firebase: Project settings > Service accounts > Generate new private key.';
  }
  if (!/BEGIN PRIVATE KEY/.test(j.private_key)) return 'The private_key in that file looks damaged. Generate a new key.';
  return { project_id: String(j.project_id), client_email: String(j.client_email), private_key: String(j.private_key) };
}

function b64url(x: Buffer | string) {
  return Buffer.from(x).toString('base64url');
}

export function serviceAccountJwt(sa: ServiceAccount, now = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/logging.read', aud: googleTokenUrl(), iat, exp: iat + 3600 }),
  );
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), sa.private_key);
  return `${header}.${claims}.${b64url(sig)}`;
}

async function accessToken(sa: ServiceAccount, f: typeof fetch, now: Date): Promise<string> {
  const res = await f(googleTokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAccountJwt(sa, now) }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || !body.access_token) {
    throw new Error(`Google did not accept the service account key (${body.error_description ?? body.error ?? res.status}). Generate a new key in Firebase.`);
  }
  return body.access_token;
}

const PLACE: Record<string, string> = {
  cloud_function: 'Cloud Function',
  cloud_run_revision: 'Cloud Functions (2nd gen) / App Hosting',
  firebase_domain: 'Hosting',
  datastore_database: 'Firestore',
  firestore_database: 'Firestore',
  audited_resource: 'Firebase service',
  identitytoolkit_project: 'Authentication',
  gae_app: 'App Engine',
};

/** The human-readable message of a log entry. */
export function entryMessage(e: any): string {
  if (typeof e?.textPayload === 'string') return e.textPayload;
  const j = e?.jsonPayload;
  if (j) return String(j.message ?? j.msg ?? j.error?.message ?? j.error ?? JSON.stringify(j)).slice(0, 2000);
  const p = e?.protoPayload;
  if (p) return String(p.status?.message ?? p.methodName ?? JSON.stringify(p)).slice(0, 2000);
  return '';
}

export async function fetchFirebaseErrors(opts: {
  serviceAccount: ServiceAccount;
  projectId?: string | null;
  fetchImpl?: typeof fetch;
  now?: Date;
  hours?: number;
}): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const project = opts.projectId || opts.serviceAccount.project_id;
  const token = await accessToken(opts.serviceAccount, f, now);
  const since = new Date(now.getTime() - (opts.hours ?? 24) * 3600_000).toISOString();
  const res = await f(`${loggingApiBase()}/v2/entries:list`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      resourceNames: [`projects/${project}`],
      filter: `severity>=ERROR AND timestamp>="${since}"`,
      orderBy: 'timestamp desc',
      pageSize: 300,
    }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 403) throw new Error('The service account cannot read logs. In Google Cloud IAM, give it the "Logs Viewer" role.');
    throw new Error(`Cloud Logging returned ${res.status}${t ? `: ${t.slice(0, 200)}` : ''}`);
  }
  const body = (await res.json()) as any;
  const out: ProdError[] = [];
  for (const e of (body?.entries ?? []) as any[]) {
    const msg = entryMessage(e).trim();
    if (!msg) continue;
    const first = msg.split('\n').find((l) => l.trim()) ?? msg;
    const type = String(e?.resource?.type ?? '');
    const fn = e?.resource?.labels?.function_name ?? e?.resource?.labels?.service_name ?? '';
    const place = `${PLACE[type] ?? 'Firebase'}${fn ? ` "${fn}"` : ''}`;
    out.push({
      ref: `firebase:${e.insertId ?? `${e.timestamp}:${first.slice(0, 60)}`}`,
      title: `Firebase ${place} error: ${first.slice(0, 140)}`,
      errorText: msg.slice(0, 1500),
      body: `${place} logged this error in ${project}.`,
      occurredAt: e.timestamp ?? now.toISOString(),
      url: `https://console.cloud.google.com/logs/query?project=${encodeURIComponent(project)}`,
    });
  }
  return out;
}
