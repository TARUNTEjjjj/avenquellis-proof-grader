import {fileURLToPath} from 'node:url';
import {createFileReader} from '../scripts/resources/resource-server.mjs';

const configPath = new URL('../resources/sources.json', import.meta.url);
const snapshotPath = fileURLToPath(new URL('../resources/catalog.json', import.meta.url));
const readResources = createFileReader(configPath, snapshotPath);

/** Public metadata only. Refresh is an offline/server job, never visitor-triggered. */
export async function handleResources(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/api/resources') return false;
  const send = (status, body, headers = {}) => {
    if (req.aborted || res.destroyed) return true;
    if (!req.complete) res.shouldKeepAlive = false;
    res.writeHead(status, {'Content-Type':'application/json; charset=utf-8', 'X-Content-Type-Options':'nosniff', 'Cache-Control':'no-store', ...headers});
    res.end(status === 304 ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body));
    return true;
  };
  if (req.method !== 'GET') return send(405, {error:'Use GET.'}, {'Allow':'GET'});
  if ([...url.searchParams.keys()].some(key => !['category','q','limit'].includes(key))) return send(400, {error:'Unknown resource filter.'});
  const rawLimit = url.searchParams.get('limit');
  const limit = rawLimit === null ? 50 : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || (url.searchParams.get('q') || '').length > 200) return send(400, {error:'Use a limit from 1 to 200 and a search of at most 200 characters.'});
  try {
    const result = await readResources({category:url.searchParams.get('category') || undefined, q:url.searchParams.get('q') || '', limit});
    if (!result) return send(400, {error:'Unknown resource category.'});
    const headers = {'ETag':result.tag, 'Cache-Control':'private, no-cache'};
    const match = req.headers['if-none-match'];
    const same = match === '*' || match?.split(',').some(tag => tag.trim().replace(/^W\//, '') === result.tag);
    return same ? send(304, null, headers) : send(200, result.bytes, headers);
  } catch {
    return send(503, {error:'The resource catalog is temporarily unavailable.'});
  }
}
