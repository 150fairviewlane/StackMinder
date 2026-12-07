// Cloudflare source: Worker errors, failed Pages deployments, and domain,
// DNS and SSL problems that confuse non-coders ("too many redirects",
// "your connection is not private", "nameservers not set").
//
// Uses a Cloudflare API token. Suggested permissions (read only):
//   Account > Workers Observability: Read   (Worker errors)
//   Account > Cloudflare Pages: Read        (failed deployments)
//   Zone > Zone: Read, Zone > SSL and Certificates: Read, Zone > Zone Settings: Read
//
// Built from Cloudflare's API docs and SDK types (Dec 2026):
//   POST /accounts/{account_id}/workers/observability/telemetry/query
//        { queryId, timeframe: { from, to } (ms), view: 'events', limit,
//          parameters: { filters: [{ key: '$metadata.error', operation: 'exists', type: 'string' }] } }
//        -> result.events.events[]: { timestamp, $metadata: { id, error, message, service, level, statusCode } }
//   GET  /accounts/{account_id}/pages/projects/{name}/deployments -> result[]: { id, url, created_on, latest_stage: { name, status } }
//   GET  /zones?name={domain} -> result[]: { id, name, status: initializing | pending | active | moved, name_servers }
//   GET  /zones/{zone_id}/settings/ssl -> result: { value: off | flexible | full | strict }
//   GET  /zones/{zone_id}/ssl/certificate_packs?status=all -> result[]: { id, status, hosts }
// NEEDS LIVE CHECK: observability response nesting and token permission names.

import type { ProdError } from './production.js';

export const cloudflareApiBase = () => (process.env.CLOUDFLARE_API_URL || 'https://api.cloudflare.com/client/v4').replace(/\/$/, '');

export interface CloudflareSettings {
  account?: string | null;
  zone?: string | null; // domain name, e.g. myapp.com
  pages?: string | null; // Pages project name
  worker?: string | null; // Worker name (optional filter)
}

async function call(f: typeof fetch, token: string, path: string, init?: { method?: string; body?: unknown }): Promise<any> {
  const res = await f(`${cloudflareApiBase()}${path}`, {
    method: init?.method ?? 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok || body?.success === false) {
    const msg = body?.errors?.[0]?.message ?? res.statusText;
    if (res.status === 403 || /authentication|permission/i.test(String(msg))) {
      throw new Error(`Cloudflare token is missing a permission for ${path.split('/').slice(0, 4).join('/')} (${msg}).`);
    }
    throw new Error(`Cloudflare returned ${res.status}: ${String(msg).slice(0, 200)}`);
  }
  return body;
}

export async function fetchCloudflareErrors(opts: { token: string; settings: CloudflareSettings; fetchImpl?: typeof fetch; now?: Date; hours?: number }): Promise<ProdError[]> {
  const f = opts.fetchImpl ?? fetch;
  const now = opts.now ?? new Date();
  const { account, zone, pages, worker } = opts.settings;
  const out: ProdError[] = [];
  const problems: string[] = [];
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      problems.push(`${what}: ${(err as Error).message}`);
    }
  };

  // 1. Worker errors (exceptions, failed requests).
  if (account) {
    await attempt('Workers', async () => {
      const filters: any[] = [{ key: '$metadata.error', operation: 'exists', type: 'string' }];
      if (worker) filters.push({ key: '$metadata.service', operation: 'eq', type: 'string', value: worker });
      const body = await call(f, opts.token, `/accounts/${encodeURIComponent(account)}/workers/observability/telemetry/query`, {
        method: 'POST',
        body: {
          queryId: 'stackminder-worker-errors',
          timeframe: { from: now.getTime() - (opts.hours ?? 24) * 3600_000, to: now.getTime() },
          view: 'events',
          limit: 100,
          parameters: { filters },
        },
      });
      const events: any[] = body?.result?.events?.events ?? body?.result?.events ?? [];
      for (const e of Array.isArray(events) ? events : []) {
        const m = e?.$metadata ?? {};
        const msg = String(m.error ?? m.message ?? '').trim();
        if (!msg) continue;
        const svc = m.service ?? worker ?? 'Worker';
        out.push({
          ref: `cloudflare:worker:${m.id ?? `${e.timestamp}:${msg.slice(0, 40)}`}`,
          title: `Cloudflare Worker "${svc}" error: ${msg.split('\n')[0].slice(0, 140)}`,
          errorText: msg.slice(0, 1500),
          body: `The Worker "${svc}" threw this error${m.statusCode ? ` (status ${m.statusCode})` : ''}.`,
          occurredAt: new Date(Number(e.timestamp) || now.getTime()).toISOString(),
          url: 'https://dash.cloudflare.com/?to=/:account/workers/overview',
        });
      }
    });
  }

  // 2. Failed Pages deployments.
  if (account && pages) {
    await attempt('Pages', async () => {
      const body = await call(f, opts.token, `/accounts/${encodeURIComponent(account)}/pages/projects/${encodeURIComponent(pages)}/deployments`);
      for (const d of ((body?.result ?? []) as any[]).slice(0, 10)) {
        if (d?.latest_stage?.status !== 'failure') continue;
        const stage = d.latest_stage.name ?? 'build';
        out.push({
          ref: `cloudflare:pages:${d.id}`,
          title: `Cloudflare Pages ${stage} failed for ${pages}`,
          errorText: `Cloudflare Pages deployment failed at the ${stage} stage`,
          body: `A deployment of ${pages} failed at the "${stage}" step. Open the deployment's build log in Cloudflare for the exact error.`,
          occurredAt: d.created_on ?? now.toISOString(),
          url: d.url,
        });
      }
    });
  }

  // 3. Domain, DNS and SSL.
  if (zone) {
    await attempt('Domain', async () => {
      const zones = await call(f, opts.token, `/zones?name=${encodeURIComponent(zone)}`);
      const z = (zones?.result ?? [])[0];
      if (!z) {
        out.push({
          ref: `cloudflare:zone-missing:${zone}`,
          title: `Cloudflare can't find the domain ${zone}`,
          errorText: `Cloudflare zone not found for ${zone}`,
          body: `${zone} is not in this Cloudflare account, or the token can't see it.`,
          occurredAt: now.toISOString(),
        });
        return;
      }
      if (z.status === 'pending' || z.status === 'initializing' || z.status === 'moved') {
        out.push({
          ref: `cloudflare:zone-status:${zone}:${z.status}`,
          title: `${zone} is not active on Cloudflare (nameservers not switched)`,
          errorText: `Cloudflare zone ${zone} status ${z.status}: nameservers not updated at the registrar`,
          body: `Cloudflare says ${zone} is "${z.status}". At your domain registrar, replace the nameservers with Cloudflare's: ${(z.name_servers ?? []).join(', ') || 'see the Cloudflare overview page'}. It can take up to 24 hours.`,
          occurredAt: now.toISOString(),
          url: `https://dash.cloudflare.com/`,
        });
      }
      const ssl = await call(f, opts.token, `/zones/${z.id}/settings/ssl`).catch(() => null);
      if (ssl?.result?.value === 'flexible') {
        out.push({
          ref: `cloudflare:ssl-flexible:${zone}`,
          title: `${zone} uses Cloudflare SSL "Flexible" (common cause of "too many redirects")`,
          errorText: `ERR_TOO_MANY_REDIRECTS Cloudflare SSL mode Flexible on ${zone}`,
          body: `With Flexible, Cloudflare talks to your host over plain http, and hosts like Vercel, Netlify and Replit redirect back to https, which loops forever. Set SSL/TLS to "Full (strict)".`,
          occurredAt: now.toISOString(),
        });
      } else if (ssl?.result?.value === 'off') {
        out.push({
          ref: `cloudflare:ssl-off:${zone}`,
          title: `${zone} has Cloudflare SSL switched off`,
          errorText: `Cloudflare SSL off on ${zone}: browsers show not secure`,
          body: `Visitors can't use https on ${zone}. Set SSL/TLS to "Full (strict)".`,
          occurredAt: now.toISOString(),
        });
      }
      const packs = await call(f, opts.token, `/zones/${z.id}/ssl/certificate_packs?status=all`).catch(() => null);
      for (const p of (packs?.result ?? []) as any[]) {
        if (!p?.status || p.status === 'active') continue;
        out.push({
          ref: `cloudflare:cert:${p.id}:${p.status}`,
          title: `SSL certificate for ${zone} is "${String(p.status).replace(/_/g, ' ')}"`,
          errorText: `Cloudflare edge certificate ${p.status} for ${(p.hosts ?? [zone]).join(', ')}`,
          body: `The certificate covering ${(p.hosts ?? [zone]).join(', ')} is not active, so visitors may see "Your connection is not private". Check SSL/TLS > Edge Certificates.`,
          occurredAt: now.toISOString(),
        });
      }
    });
  }

  if (!out.length && problems.length) throw new Error(problems.join(' '));
  if (problems.length) console.warn('[cloudflare]', problems.join(' '));
  return out;
}
