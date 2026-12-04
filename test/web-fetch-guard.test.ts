import { describe, it, expect, afterEach } from 'vitest';

// web_fetch asks agentlens first and falls back to fetching the URL itself.
// agentlens refuses internal addresses (and redirects into them) with HTTP 403
// and {"detail": "Blocked: <reason>"}. That refusal must be final: falling back
// turned it into an unguarded fetch of the very URL agentlens refused.
//
// A target site's own 403 never arrives as HTTP 403 from agentlens: /parse
// answers 200 with the site's status in the body (`status_code`). The only
// HTTP 403 agentlens sends is its own "Blocked:" refusal.

const AGENTLENS = 'http://10.0.153.99:7001';
const PUBLIC = 'http://93.184.216.34';   // a literal public address: no DNS involved

type Route = (url: URL, init?: RequestInit) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Replace fetch with a router. Records every URL contacted and, like the
 *  real fetch, follows redirects itself unless asked for redirect: 'manual'. */
function fakeNet(route: Route): string[] {
  const hits: string[] = [];
  const f = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url = new URL(String(input instanceof Request ? input.url : input));
    for (let hop = 0; hop < 20; hop++) {
      hits.push(url.href);
      const res = await route(url, init);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc && init?.redirect !== 'manual') {
        url = new URL(loc, url);
        continue;
      }
      return res;
    }
    throw new TypeError('fetch failed: redirect count exceeded');
  };
  globalThis.fetch = f as typeof fetch;
  return hits;
}

const html = (body: string, status = 200) =>
  new Response(`<html><body><p>${body}</p></body></html>`, { status, headers: { 'content-type': 'text/html' } });
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const redirect = (to: string, status = 302) =>
  new Response(null, { status, headers: { location: to } });

async function webFetch(agentlensUrl: string | null, url: string) {
  const { registerWebTools } = await import('../src/tools/web.js');
  const tool = registerWebTools({ agentlensUrl } as never).find((t) => t.name === 'web_fetch')!;
  return tool.execute({ url });
}

const isAgentlens = (u: URL) => u.origin === AGENTLENS;

describe('an agentlens refusal is final', () => {
  it('returns the refusal to the model and never contacts the target', async () => {
    const hits = fakeNet((u) => {
      if (isAgentlens(u)) return json({ detail: 'Blocked: refusing to fetch internal address 10.0.0.5' }, 403);
      return html('internal secret');
    });
    const r = await webFetch(AGENTLENS, 'http://10.0.0.5/admin');
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('Blocked: refusing to fetch internal address 10.0.0.5');
    expect(hits.filter((h) => !h.startsWith(AGENTLENS))).toEqual([]);
  });

  it('holds for a public URL whose redirect agentlens refused', async () => {
    const hits = fakeNet((u) => {
      if (isAgentlens(u)) return json({ detail: 'Blocked: refusing to fetch internal address 192.168.1.1' }, 403);
      if (u.href === `${PUBLIC}/r`) return redirect('http://192.168.1.1/');
      return html('router admin');
    });
    const r = await webFetch(AGENTLENS, `${PUBLIC}/r`);
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('Blocked:');
    expect(hits.filter((h) => !h.startsWith(AGENTLENS))).toEqual([]);
  });
});

describe('the fallback stays for real agentlens outages', () => {
  const outages: Array<[string, Route | null]> = [
    ['unset', null],
    ['unreachable', () => { throw new TypeError('fetch failed'); }],
    ['5xx', () => json({ detail: 'Fetch failed: boom' }, 502)],
    ['empty content', () => json({ title: 't', content: '' })],
    ['a 403 that is not its own refusal', () => json({ detail: 'Forbidden' }, 403)],
  ];
  for (const [name, agentlens] of outages) {
    it(`agentlens ${name}: reads the public page itself`, async () => {
      const hits = fakeNet((u) => {
        if (isAgentlens(u)) return agentlens!(u);
        if (u.href === `${PUBLIC}/page`) return html('hello from the public page');
        throw new Error(`unexpected ${u.href}`);
      });
      const r = await webFetch(agentlens ? AGENTLENS : null, `${PUBLIC}/page`);
      expect(r.success).toBe(true);
      expect(String(r.output)).toContain('hello from the public page');
      expect(hits).toContain(`${PUBLIC}/page`);
    });
  }

  it('a site that refused agentlens comes back as agentlens content (HTTP 200), no fallback', async () => {
    const hits = fakeNet((u) => {
      if (isAgentlens(u)) return json({ title: 'Access denied', content: 'You do not have access', status_code: 403, wall_type: 'anti_scraping_block' });
      throw new Error(`unexpected ${u.href}`);
    });
    const r = await webFetch(AGENTLENS, `${PUBLIC}/page`);
    expect(r.success).toBe(true);
    expect(String(r.output)).toContain('You do not have access');
    expect(hits.every((h) => h.startsWith(AGENTLENS))).toBe(true);
  });
});

describe('the fallback refuses internal addresses', () => {
  const internal = [
    'http://127.0.0.1:5433/',
    'http://10.0.153.71:8791/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',              // CGNAT
    'http://[::1]/',
    'http://[::ffff:10.0.0.1]/',       // IPv4-mapped IPv6
    'http://localhost:8484/',          // a name that resolves to loopback
    'http://[64:ff9b:1::a00:1]/',      // local-use NAT64 64:ff9b:1::/48
    'http://192.88.99.1/',             // 6to4 relay anycast 192.88.99.0/24
    'http://[::ffff:0:a00:1]/',        // SIIT ::ffff:0:0:0/96, embeds 10.0.0.1
  ];
  for (const target of internal) {
    it(`agentlens down: refuses ${target} without contacting it`, async () => {
      const hits = fakeNet((u) => {
        if (isAgentlens(u)) throw new TypeError('fetch failed');
        return html('internal secret');
      });
      const r = await webFetch(AGENTLENS, target);
      expect(r.success).toBe(false);
      expect(String(r.error)).toMatch(/Blocked/);
      expect(hits.filter((h) => !h.startsWith(AGENTLENS))).toEqual([]);
    });
  }

  for (const to of ['http://10.0.0.5/admin', 'http://localhost:7001/', 'http://[fd00::1]/']) {
    it(`refuses a public URL that redirects to ${to}`, async () => {
      const hits = fakeNet((u) => {
        if (isAgentlens(u)) throw new TypeError('fetch failed');
        if (u.href === `${PUBLIC}/r`) return redirect(to);
        return html('internal secret');
      });
      const r = await webFetch(AGENTLENS, `${PUBLIC}/r`);
      expect(r.success).toBe(false);
      expect(String(r.error)).toMatch(/Blocked/);
      expect(hits).toEqual([`${AGENTLENS}/parse?url=${encodeURIComponent(`${PUBLIC}/r`)}`, `${PUBLIC}/r`]);
    });
  }

  it('follows public redirects by hand, at most 5', async () => {
    fakeNet((u) => {
      const n = Number(u.pathname.slice(1) || 0);
      return n < 3 ? redirect(`/${n + 1}`, 301) : html(`landed at ${n}`);
    });
    const ok = await webFetch(null, `${PUBLIC}/0`);
    expect(ok.success).toBe(true);
    expect(String(ok.output)).toContain('landed at 3');

    fakeNet((u) => redirect(`/${Number(u.pathname.slice(1) || 0) + 1}`));
    const loop = await webFetch(null, `${PUBLIC}/0`);
    expect(loop.success).toBe(false);
    expect(String(loop.error)).toMatch(/too many redirects/i);
  });
});

describe('address rule', () => {
  it('classifies addresses', async () => {
    const { isForbiddenAddress } = await import('../src/tools/net-guard.js');
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.1.1',
      '100.64.0.1', '100.127.255.255', '0.0.0.0', '224.0.0.1', '::', '::1', 'fe80::1', 'fd12::1',
      '::ffff:127.0.0.1', '::ffff:a00:1', '::ffff:0:a00:1', '64:ff9b:1::a00:1', '192.88.99.1',
      '100::1', '2001:db8::1', '2001:1ff::1', '3fff::1', '4000::1', 'not-an-ip']) {
      expect(isForbiddenAddress(ip), ip).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111']) {
      expect(isForbiddenAddress(ip), ip).toBe(false);
    }
  });
});
