import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Tests for issue #1196: PWA offline caching privacy-aware.
 *
 * These tests exercise the service worker logic in isolation by loading the
 * service worker source and running it inside a minimal simulated worker
 * environment (CacheStorage, fetch, clients, etc.). They verify:
 *  - private booking/profile API responses are never written to persistent caches
 *  - user-specific caches are purged on logout and account switch
 *  - public static assets remain cacheable and available offline
 *  - offline UI marks stale content and disables unsafe mutations
 */

type CacheEntry = { request: Request; response: Response };

class FakeCache {
  private entries = new Map<string, CacheEntry>();

  private key(request: Request | string): string {
    const url = typeof request === 'string' ? request : request.url;
    return url;
  }

  async match(request: Request | string): Promise<Response | undefined> {
    const entry = this.entries.get(this.key(request));
    if (!entry) return undefined;
    // Return a clone so callers can consume the body.
    return entry.response.clone();
  }

  async put(request: Request | string, response: Response): Promise<void> {
    const req = typeof request === 'string' ? new Request(request) : request;
    this.entries.set(this.key(req), { request: req, response: response.clone() });
  }

  async delete(request: Request | string): Promise<boolean> {
    return this.entries.delete(this.key(request));
  }

  async keys(): Promise<Request[]> {
    return Array.from(this.entries.values()).map((e) => e.request);
  }

  async addAll(requests: (Request | string)[]): Promise<void> {
    for (const req of requests) {
      const url = typeof req === 'string' ? req : req.url;
      const res = await fakeFetch(url);
      await this.put(req, res);
    }
  }

  async add(request: Request | string): Promise<void> {
    const url = typeof request === 'string' ? request : request.url;
    const res = await fakeFetch(url);
    await this.put(request, res);
  }

  async matchAll(request?: Request | string): Promise<Response[]> {
    if (!request) {
      return Array.from(this.entries.values()).map((e) => e.response.clone());
    }
    const entry = this.entries.get(this.key(request));
    return entry ? [entry.response.clone()] : [];
  }

  get size(): number {
    return this.entries.size;
  }

  has(request: Request | string): boolean {
    return this.entries.has(this.key(request));
  }
}

class FakeCacheStorage {
  private caches = new Map<string, FakeCache>();

  async open(name: string): Promise<FakeCache> {
    let cache = this.caches.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.caches.set(name, cache);
    }
    return cache;
  }

  async has(name: string): Promise<boolean> {
    return this.caches.has(name);
  }

  async delete(name: string): Promise<boolean> {
    return this.caches.delete(name);
  }

  async keys(): Promise<string[]> {
    return Array.from(this.caches.keys());
  }

  async match(request: Request | string): Promise<Response | undefined> {
    for (const cache of this.caches.values()) {
      const res = await cache.match(request);
      if (res) return res;
    }
    return undefined;
  }

  getCache(name: string): FakeCache | undefined {
    return this.caches.get(name);
  }

  reset(): void {
    this.caches.clear();
  }
}

const PUBLIC_ASSETS = [
  'https://app.example.com/',
  'https://app.example.com/offline.html',
  'https://app.example.com/manifest.webmanifest',
  'https://app.example.com/assets/app.js',
  'https://app.example.com/assets/app.css',
  'https://app.example.com/icons/icon-192.png',
];

const PRIVATE_API_PATHS = [
  'https://app.example.com/api/bookings',
  'https://app.example.com/api/bookings/123',
  'https://app.example.com/api/profile',
  'https://app.example.com/api/me',
  'https://app.example.com/api/rental-dashboard',
  'https://app.example.com/api/rental-dashboard/summary',
  'https://app.example.com/api/notifications',
];

let cacheStorage: FakeCacheStorage;
let online = true;
let fetchLog: string[] = [];

function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  fetchLog.push(url);

  if (!online) {
    return Promise.reject(new TypeError('Failed to fetch'));
  }

  if (url.endsWith('/offline.html')) {
    return Promise.resolve(
      new Response('<!doctype html><title>Offline</title><p>You are offline</p>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
  }

  if (url.includes('/api/')) {
    return Promise.resolve(
      new Response(JSON.stringify({ url, private: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }

  return Promise.resolve(
    new Response(`asset:${url}`, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    }),
  );
}

type WorkerScope = {
  caches: FakeCacheStorage;
  fetch: typeof fakeFetch;
  addEventListener: (type: string, listener: (event: any) => void) => void;
  skipWaiting: () => Promise<void>;
  clients: {
    claim: () => Promise<void>;
    matchAll: () => Promise<any[]>;
    openWindow: (url: string) => Promise<any>;
  };
  registration: { scope: string };
  location: { origin: string; href: string };
  self: WorkerScope;
  _listeners: Record<string, ((event: any) => void)[]>;
  _dispatch: (type: string, event: any) => Promise<void>;
};

function createWorkerScope(): WorkerScope {
  const listeners: Record<string, ((event: any) => void)[]> = {};
  const scope: WorkerScope = {
    caches: cacheStorage as unknown as FakeCacheStorage,
    fetch: fakeFetch as unknown as typeof fakeFetch,
    addEventListener(type, listener) {
      (listeners[type] ||= []).push(listener);
    },
    async skipWaiting() {
      /* noop */
    },
    clients: {
      async claim() {
        /* noop */
      },
      async matchAll() {
        return [];
      },
      async openWindow() {
        return null;
      },
    },
    registration: { scope: 'https://app.example.com/' },
    location: { origin: 'https://app.example.com', href: 'https://app.example.com/sw.js' },
    self: undefined as unknown as WorkerScope,
    _listeners: listeners,
    async _dispatch(type, event) {
      const handlers = listeners[type] || [];
      for (const handler of handlers) {
        handler(event);
      }
      if (event && event._waitUntilPromises) {
        await Promise.all(event._waitUntilPromises);
      }
    },
  };
  scope.self = scope;
  return scope;
}

function makeExtendableEvent(): any {
  const event: any = {
    _waitUntilPromises: [] as Promise<any>[],
    waitUntil(promise: Promise<any>) {
      event._waitUntilPromises.push(Promise.resolve(promise));
    },
    respondWith(promise: Promise<any>) {
      event._responsePromise = Promise.resolve(promise);
    },
  };
  return event;
}

async function loadServiceWorker(): Promise<WorkerScope> {
  const swPath = resolve(__dirname, '../../public/sw.js');
  const source = readFileSync(swPath, 'utf8');
  const scope = createWorkerScope();

  // Execute the service worker source with the simulated global scope.
  const fn = new Function(
    'self',
    'caches',
    'fetch',
    'addEventListener',
    'skipWaiting',
    'clients',
    'registration',
    'location',
    'Response',
    'Request',
    'Headers',
    'URL',
    'console',
    source,
  );

  fn(
    scope.self,
    scope.caches,
    scope.fetch,
    scope.addEventListener,
    scope.skipWaiting,
    scope.clients,
    scope.registration,
    scope.location,
    Response,
    Request,
    Headers,
    URL,
    console,
  );

  return scope;
}

async function dispatchFetch(scope: WorkerScope, url: string, init?: RequestInit): Promise<Response> {
  const request = new Request(url, init);
  const event = makeExtendableEvent();
  event.request = request;
  await scope._dispatch('fetch', event);
  if (event._responsePromise) {
    return event._responsePromise;
  }
  // Fall back to network if the SW did not respond.
  return fakeFetch(request);
}

async function dispatchMessage(scope: WorkerScope, data: any): Promise<void> {
  const event = makeExtendableEvent();
  event.data = data;
  await scope._dispatch('message', event);
}

async function activateWorker(scope: WorkerScope): Promise<void> {
  const event = makeExtendableEvent();
  await scope._dispatch('activate', event);
}

async function installWorker(scope: WorkerScope): Promise<void> {
  const event = makeExtendableEvent();
  await scope._dispatch('install', event);
}

describe('PWA offline cache privacy (#1196)', () => {
  beforeEach(() => {
    cacheStorage = new FakeCacheStorage();
    online = true;
    fetchLog = [];
    vi.stubGlobal('caches', cacheStorage);
    vi.stubGlobal('fetch', fakeFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('never caches private booking or profile API responses', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    for (const url of PRIVATE_API_PATHS) {
      const response = await dispatchFetch(scope, url);
      expect(response.status).toBe(200);
      // Consume the body to ensure the SW did not need to clone it for caching.
      await response.text();
    }

    // No cache should contain any private API response.
    for (const cacheName of await cacheStorage.keys()) {
      const cache = cacheStorage.getCache(cacheName)!;
      const keys = await cache.keys();
      for (const req of keys) {
        expect(req.url).not.toMatch(/\/api\/(bookings|profile|me|rental-dashboard|notifications)/);
      }
    }
  });

  it('keeps public static assets cacheable and available offline', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    // Warm the cache by fetching public assets while online.
    for (const url of PUBLIC_ASSETS) {
      const response = await dispatchFetch(scope, url);
      expect(response.status).toBe(200);
      await response.text();
    }

    // Go offline and verify public assets are still served from cache.
    online = false;
    for (const url of PUBLIC_ASSETS) {
      const response = await dispatchFetch(scope, url);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body.length).toBeGreaterThan(0);
    }
  });

  it('serves the offline page for navigation requests when offline', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    online = false;
    const response = await dispatchFetch(scope, 'https://app.example.com/bookings/123', {
      headers: { accept: 'text/html' },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body.toLowerCase()).toContain('offline');
  });

  it('purges user-specific caches on logout', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    // Simulate a user-specific cache being populated (e.g. by an older SW version
    // or a shared cache name).
    const userCache = await cacheStorage.open('user-data-v1');
    await userCache.put(
      'https://app.example.com/api/bookings',
      new Response(JSON.stringify([{ id: 1, guest: 'Alice' }]), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    await userCache.put(
      'https://app.example.com/api/profile',
      new Response(JSON.stringify({ name: 'Alice' }), {
        headers: { 'content-type': 'application/json' },
      }),
    );

    expect(await cacheStorage.has('user-data-v1')).toBe(true);

    await dispatchMessage(scope, { type: 'LOGOUT' });

    // User-specific cache must be gone.
    expect(await cacheStorage.has('user-data-v1')).toBe(false);

    // And no remaining cache may hold the previous user's private data.
    for (const cacheName of await cacheStorage.keys()) {
      const cache = cacheStorage.getCache(cacheName)!;
      for (const req of await cache.keys()) {
        expect(req.url).not.toContain('/api/bookings');
        expect(req.url).not.toContain('/api/profile');
      }
    }
  });

  it('purges user-specific caches on account switch', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    const userCache = await cacheStorage.open('user-data-v1');
    await userCache.put(
      'https://app.example.com/api/bookings',
      new Response(JSON.stringify([{ id: 1, guest: 'Alice' }]), {
        headers: { 'content-type': 'application/json' },
      }),
    );

    await dispatchMessage(scope, { type: 'ACCOUNT_SWITCH', userId: 'bob' });

    expect(await cacheStorage.has('user-data-v1')).toBe(false);
  });

  it('does not reveal previous user bookings or profile after logout while offline', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    // While online, the previous user's private data is fetched but must not be cached.
    for (const url of PRIVATE_API_PATHS) {
      const res = await dispatchFetch(scope, url);
      await res.text();
    }

    // Logout, then go offline.
    await dispatchMessage(scope, { type: 'LOGOUT' });
    online = false;

    // Attempting to access private endpoints offline must not return cached private data.
    for (const url of PRIVATE_API_PATHS) {
      let response: Response | undefined;
      try {
        response = await dispatchFetch(scope, url);
      } catch {
        response = undefined;
      }

      if (response) {
        const body = await response.text();
        // If a response is returned, it must not contain the previous user's data.
        expect(body).not.toContain('Alice');
        expect(body).not.toContain('"private":true');
      }
    }
  });

  it('marks stale content and disables unsafe mutations while offline', async () => {
    const scope = await loadServiceWorker();
    await installWorker(scope);
    await activateWorker(scope);

    // Warm a public asset so it can be served from cache offline.
    const assetUrl = 'https://app.example.com/assets/app.js';
    const warm = await dispatchFetch(scope, assetUrl);
    await warm.text();

    online = false;

    // Cached public asset should be served with a header indicating it may be stale.
    const cached = await dispatchFetch(scope, assetUrl);
    expect(cached.status).toBe(200);
    const staleHeader =
      cached.headers.get('x-sw-stale') ||
      cached.headers.get('x-offline-stale') ||
      cached.headers.get('x-cache-status');
    expect(staleHeader).toBeTruthy();
    expect(String(staleHeader).toLowerCase()).toMatch(/stale|offline/);

    // Unsafe mutations (non-GET) must be rejected while offline.
    const mutation = await dispatchFetch(scope, 'https://app.example.com/api/bookings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ guest: 'Alice' }),
    });
    expect(mutation.status).toBeGreaterThanOrEqual(400);
    expect(mutation.status).toBeLessThan(600);
  });
});