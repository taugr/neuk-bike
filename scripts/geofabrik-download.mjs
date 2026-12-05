import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { inflateSync } from 'node:zlib';
import { OSMTransform } from 'osm-pbf-parser-node';
import { maximumSourceAgeDays } from './data-release-utils.mjs';
export { maximumSourceAgeDays } from './data-release-utils.mjs';

const origin = 'https://download.geofabrik.de';
const day = 86_400_000;
const probeBytes = 65_536;

function trustedUrl(value, paths) {
  const url = new URL(value);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (paths && !paths.includes(url.pathname))
  )
    throw new Error(`Untrusted or mismatched Geofabrik URL: ${url}`);
  return url;
}

function sourceUrls(value) {
  const latest = trustedUrl(value);
  if (!/^\/[a-z0-9/-]+-latest\.osm\.pbf$/.test(latest.pathname))
    throw new Error(`Expected a Geofabrik latest extract URL: ${latest}`);
  const stem = latest.pathname.replace(/-latest\.osm\.pbf$/, '');
  return { latest, stem, page: new URL(`${stem}/index.html`, origin) };
}

function extractUrls(stem, suffix) {
  const filename = `${basename(stem)}-${suffix}.osm.pbf`;
  return [
    new URL(`${stem}-${suffix}.osm.pbf`, origin).href,
    new URL(`${stem}/${filename}`, origin).href,
  ];
}

function extractLink(html, page, urls) {
  return [...html.matchAll(/href="([^"]+)"/gi)]
    .map(([, href]) => new URL(href, page).href)
    .find((href) => urls.includes(href));
}

export function describeDownloadError(error) {
  const messages = [];
  for (
    let current = error;
    current && messages.length < 4;
    current = current.cause
  )
    messages.push(
      `${current.message ?? current}${current.code ? ` (${current.code})` : ''}`,
    );
  return messages.join(': ');
}

export function isRetryableSourceError(error) {
  return (
    error.retryable === true ||
    error instanceof TypeError ||
    error.name === 'TimeoutError' ||
    error.name === 'AbortError'
  );
}

// Redirects are explicit: the proxy's erroneous .pbf/ redirect must never be
// followed, and extract requests cannot leave the official region's paths.
async function request(url, init, paths, options) {
  const {
    fetcher = fetch,
    log = console.warn,
    sleep = (ms) => new Promise((accept) => setTimeout(accept, ms)),
  } = options;
  const delays = options.metadata ? [5_000, 15_000] : [1_000];
  const attempts = delays.length + 1;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let current = trustedUrl(url, paths);
    const seen = new Set();
    try {
      for (let hop = 0; hop <= 4; hop += 1) {
        if (seen.has(current.href))
          throw new Error(`Redirect loop at ${current}`);
        seen.add(current.href);
        const response = await fetcher(current.href, {
          ...init,
          redirect: 'manual',
          headers: { 'Accept-Encoding': 'identity', ...init.headers },
          signal: AbortSignal.timeout(
            options.timeoutMs ??
              (init.method === 'HEAD' || init.headers?.Range
                ? 30_000
                : 900_000),
          ),
        });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (!location)
            throw new Error(`Redirect without Location at ${current}`);
          const next = new URL(location, current);
          log(
            `Geofabrik ${init.method ?? 'GET'} attempt ${attempt}/${attempts}: ${response.status} ${current} -> ${next}`,
          );
          current = trustedUrl(next, paths);
          if (hop === 4)
            throw new Error(`Redirect limit exceeded at ${current}`);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          const error = new Error(
            `HTTP ${response.status} ${response.statusText} at ${current}`,
          );
          error.httpStatus = response.status;
          error.retryable = response.status >= 500 || response.status === 429;
          throw error;
        }
        const body = options.consumeResponse
          ? await options.consumeResponse(response)
          : undefined;
        return { response, url: current.href, body };
      }
    } catch (error) {
      log(
        `Geofabrik ${init.method ?? 'GET'} attempt ${attempt}/${attempts} ${url}: ${describeDownloadError(error)}`,
      );
      // Invalid redirects/metadata and permanent HTTP errors are not improved
      // by retrying. Metadata includes body consumption in its bounded retries.
      if (
        attempt === attempts ||
        (error.retryable !== true &&
          !(error instanceof TypeError) &&
          error.name !== 'TimeoutError' &&
          !(options.metadata && error.name === 'AbortError'))
      )
        throw error;
      await sleep(delays[attempt - 1]);
    }
  }
}

async function boundedBody(response, maximum, prefixOnly = false) {
  if (!response.body) throw new Error('Missing response body');
  const chunks = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const available = maximum - length;
      if (!prefixOnly && value.length > available)
        throw new Error(`Response exceeds ${maximum} bytes`);
      const chunk = Buffer.from(value.subarray(0, available));
      chunks.push(chunk);
      length += chunk.length;
      if (prefixOnly && length === maximum) break;
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

export function validateSourceTimestamp(timestamp, now = Date.now()) {
  const time = Date.parse(timestamp);
  if (
    !Number.isFinite(time) ||
    time > now ||
    now - time > maximumSourceAgeDays * day
  )
    throw new Error(
      `Missing, future or stale OSM source timestamp: ${timestamp}`,
    );
  return new Date(time).toISOString();
}

export function parsePublication(html, latestUrl, now = Date.now(), pageUrl) {
  const { latest, stem, page } = sourceUrls(latestUrl);
  const base = pageUrl ?? page;
  const latestLinks = extractUrls(stem, 'latest');
  // Bind the cutoff to the correct latest link, not another format or region.
  const item = [...html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].find(
    ([, value]) => extractLink(value, base, latestLinks),
  )?.[1];
  const timestamp = item?.match(
    /contains all OSM data up to\s+(?:<time\b[^>]*\bdatetime=")?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))(?=[".\s<]|$)/i,
  )?.[1];
  const sourceTimestamp = validateSourceTimestamp(timestamp, now);
  const suffix = sourceTimestamp.slice(2, 10).replaceAll('-', '');
  const datedLinks = extractUrls(stem, suffix);
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].filter(
    ([, row]) => extractLink(row, base, datedLinks),
  );
  if (rows.length !== 1) {
    const error = new Error(
      `Missing or ambiguous current dated publication: ${datedLinks.join(' or ')}`,
    );
    // The latest cutoff can advance before its dated file appears. Duplicate
    // rows remain an integrity error and must not enter the readiness loop.
    error.retryable = rows.length === 0;
    throw error;
  }
  const row = rows[0][1];
  const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(
    ([, cell]) => cell.trim(),
  );
  const size = cells[2];
  const roundedSize = /^\d+(?:\.\d+)?(?:&nbsp;|\s)+[KMGT]?B$/i.test(size);
  const bytes = /^\d+$/.test(size) ? Number(size) : null;
  const date = cells[1]?.match(/<time\b[^>]*\bdatetime="([^"]+)"/i)?.[1];
  const publishedAt = Date.parse(date ?? `${cells[1]?.replace(' ', 'T')}:00Z`);
  const datedUrl = extractLink(row, base, datedLinks);
  if (
    cells.length !== 3 ||
    (bytes === null
      ? !roundedSize
      : !Number.isSafeInteger(bytes) || bytes <= 0) ||
    !Number.isFinite(publishedAt) ||
    publishedAt < Date.parse(sourceTimestamp) ||
    publishedAt > now ||
    publishedAt - Date.parse(sourceTimestamp) > 2 * day
  )
    throw new Error(`Invalid dated publication size/date: ${datedUrl}`);
  return {
    latestUrl: latest.href,
    latestExtractUrl: extractLink(item, base, latestLinks),
    datedUrl,
    sourceTimestamp,
    bytes,
    publishedAt: new Date(publishedAt).toISOString(),
  };
}

// A plan may pin only the exact dated file derived from the verified cutoff.
export function validatePinnedPublication(source, latestUrl, now = Date.now()) {
  const { latest, stem } = sourceUrls(latestUrl);
  const timestamp = validateSourceTimestamp(source.sourceTimestamp, now);
  const dated = extractUrls(stem, timestamp.slice(2, 10).replaceAll('-', ''));
  const published = Date.parse(source.publishedAt);
  if (
    source.latestUrl !== latest.href ||
    !dated.includes(source.datedUrl) ||
    source.downloadUrl !== source.datedUrl ||
    !Number.isSafeInteger(source.bytes) ||
    source.bytes <= 0 ||
    !Number.isFinite(published) ||
    published > now ||
    published < Date.parse(timestamp) ||
    published - Date.parse(timestamp) > 2 * day
  )
    throw new Error('Invalid pinned publication URL, size or date');
  return source;
}

function binaryHeaders(response, bytes, ranged = false) {
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  if (
    !['application/octet-stream', 'application/x-protobuf'].includes(type) ||
    (response.headers.get('content-encoding') &&
      response.headers.get('content-encoding') !== 'identity')
  )
    throw new Error(`Expected unencoded PBF, received ${type}`);
  if (
    !ranged &&
    (response.status !== 200 ||
      Number(response.headers.get('content-length')) !== bytes)
  )
    throw new Error(
      `PBF size/status does not match publication (${bytes} bytes)`,
    );
}

async function pbfSourceTimestamp(prefix, now = Date.now()) {
  if (prefix.length < 4) throw new Error('Truncated PBF header');
  const headerLength = prefix.readUInt32BE(0);
  if (
    headerLength < 1 ||
    headerLength > 64 * 1024 ||
    prefix.length < 4 + headerLength ||
    !prefix.subarray(4, 4 + headerLength).includes(Buffer.from('OSMHeader'))
  )
    throw new Error('Missing or invalid OSMHeader');
  const parser = new OSMTransform({ writeRaw: true });
  // A range deliberately ends inside an OSMData block; only a full-file
  // validation should require complete framing at EOF.
  parser._flush = (done) => done();
  // Consume only the first bounded prefix; the normal extraction passes still
  // decode the entire file before any dataset can be promoted.
  const records = Readable.from([prefix]).pipe(parser);
  for await (const items of records) {
    const header = items.find((item) => item.osmosis_replication_timestamp);
    if (header)
      return validateSourceTimestamp(
        new Date(header.osmosis_replication_timestamp * 1_000).toISOString(),
        now,
      );
  }
  throw new Error('Missing PBF replication timestamp');
}

async function probe(publication, value, options) {
  const paths = [
    new URL(value).pathname,
    new URL(publication.datedUrl).pathname,
  ];
  const head = await request(value, { method: 'HEAD' }, paths, options);
  // The current catalogue displays rounded sizes. Require the exact HEAD
  // length to agree with the range total and, when present, the catalogue.
  const length = head.response.headers.get('content-length');
  const bytes = publication.bytes ?? Number(length);
  if (!/^\d+$/.test(length) || !Number.isSafeInteger(bytes) || bytes <= 0)
    throw new Error('Missing or invalid exact PBF size');
  binaryHeaders(head.response, bytes);
  const end = Math.min(probeBytes, bytes) - 1;
  let sample;
  let prefixOnly = false;
  try {
    sample = await request(
      head.url,
      { headers: { Range: `bytes=0-${end}` } },
      paths,
      publication.bytes === null ? { ...options, timeoutMs: 10_000 } : options,
    );
  } catch (error) {
    if (publication.bytes !== null || error.name !== 'TimeoutError')
      throw error;
    // Cold Geofabrik mirrors sometimes stall on ranges but stream the file.
    // Verify the ordinary response length and cancel after the bounded prefix.
    sample = await request(head.url, {}, paths, {
      ...options,
      timeoutMs: 45_000,
    });
    prefixOnly = true;
  }
  try {
    binaryHeaders(sample.response, bytes, !prefixOnly);
    if (
      !prefixOnly &&
      (sample.response.status !== 206 ||
        sample.response.headers.get('content-range') !==
          `bytes 0-${end}/${bytes}`)
    )
      throw new Error('Missing or mismatched bounded PBF Content-Range');
    const prefix = await boundedBody(sample.response, end + 1, prefixOnly);
    if (prefix.length !== end + 1) throw new Error('Truncated PBF probe');
    if (
      (await pbfSourceTimestamp(prefix, options.now)) !==
      publication.sourceTimestamp
    )
      throw new Error(
        'PBF source timestamp does not match official publication',
      );
  } finally {
    if (!sample.response.bodyUsed) await sample.response.body?.cancel();
  }
  const { latestUrl, datedUrl, sourceTimestamp, publishedAt } = publication;
  return {
    latestUrl,
    datedUrl,
    sourceTimestamp,
    publishedAt,
    bytes,
    downloadUrl: sample.url,
    lastModified: head.response.headers.get('last-modified'),
    etag: head.response.headers.get('etag'),
    fallback: sample.url === datedUrl,
  };
}

// The existing parser validates complete block framing at EOF. Inflate every
// data block as well, without another full feature decode.
export async function validatePbfFile(
  path,
  expectedTimestamp,
  now = Date.now(),
) {
  const parser = new OSMTransform({ writeRaw: true });
  let headers = 0;
  let blocks = 0;
  let timestamp;
  let validationError;
  try {
    await pipeline(createReadStream(path), parser, async (records) => {
      try {
        for await (const items of records) {
          if (Buffer.isBuffer(items)) {
            // Validate each compressed payload/checksum with bounded memory, while
            // leaving feature decoding to the existing extraction passes.
            inflateSync(items, { maxOutputLength: 32 * 1024 * 1024 });
            blocks += 1;
            continue;
          }
          for (const item of items) {
            headers += 1;
            timestamp = new Date(
              item.osmosis_replication_timestamp * 1_000,
            ).toISOString();
          }
        }
      } catch (error) {
        validationError = error;
        throw error;
      }
    });
  } catch (error) {
    throw validationError ?? error;
  }
  if (headers !== 1 || blocks === 0)
    throw new Error('Incomplete or invalid PBF block framing');
  timestamp = validateSourceTimestamp(timestamp, now);
  if (expectedTimestamp && timestamp !== expectedTimestamp)
    throw new Error('PBF source timestamp does not match official publication');
  return timestamp;
}

export async function resolveGeofabrikExtract(latestUrl, options = {}) {
  const { latest, stem, page } = sourceUrls(latestUrl);
  const legacyPage = new URL(`${stem}.html`, origin);
  const paths = [page.pathname, legacyPage.pathname];
  const metadataOptions = {
    ...options,
    timeoutMs: 30_000,
    metadata: true,
    consumeResponse: async (response) => {
      if (!response.headers.get('content-type')?.startsWith('text/html')) {
        await response.body?.cancel();
        throw new Error('Expected official Geofabrik publication HTML');
      }
      return boundedBody(response, 2 * 1024 * 1024);
    },
  };
  // The legacy URL can advertise an insecure redirect to this catalogue.
  const metadata = await request(page.href, {}, paths, metadataOptions).catch(
    (error) => {
      if (error.httpStatus !== 404) throw error;
      return request(legacyPage.href, {}, paths, metadataOptions);
    },
  );
  const publication = parsePublication(
    metadata.body.toString('utf8'),
    latest.href,
    options.now,
    metadata.url,
  );
  if (!options.preferDated) {
    try {
      return await probe(publication, publication.latestExtractUrl, options);
    } catch (error) {
      (options.log ?? console.warn)(
        `Geofabrik latest failed: ${describeDownloadError(error)}; validating dated publication ${publication.datedUrl}`,
      );
    }
  }
  try {
    return await probe(publication, publication.datedUrl, options);
  } catch (error) {
    // An announced, exact dated file can still be propagating to download
    // servers. This does not permit another date, URL, or unverified PBF.
    if (error.httpStatus === 404) error.retryable = true;
    throw error;
  }
}

export async function downloadGeofabrikExtract(
  {
    url,
    outputPath,
    forceDownload = false,
    label = url,
    publication,
    expectedSha256,
  },
  options = {},
) {
  if (publication) validatePinnedPublication(publication, url, options.now);
  if (!forceDownload) {
    try {
      if ((await stat(outputPath)).size > 0) {
        const sourceTimestamp = await validatePbfFile(
          outputPath,
          publication?.sourceTimestamp,
          options.now,
        );
        if (publication) {
          if (
            (await stat(outputPath)).size !== publication.bytes ||
            !/^[a-f0-9]{64}$/.test(expectedSha256 ?? '')
          )
            throw new Error(
              'Cached PBF does not have a matching same-run receipt',
            );
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(outputPath))
            hash.update(chunk);
          if (hash.digest('hex') !== expectedSha256)
            throw new Error('Cached PBF hash differs from same-run receipt');
        }
        (options.log ?? console.log)(
          `Using cached ${label} at ${outputPath}; OSM cutoff ${sourceTimestamp}`,
        );
        return publication
          ? {
              ...publication,
              sourceTimestamp,
              sha256: expectedSha256,
              cached: true,
            }
          : { sourceTimestamp, cached: true };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await mkdir(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.download`;
  let source = publication ?? (await resolveGeofabrikExtract(url, options));
  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await rm(temporary, { force: true });
        (options.log ?? console.log)(
          `Downloading ${label}, attempt ${attempt}/2: ${source.downloadUrl}; ${source.bytes} bytes, OSM cutoff ${source.sourceTimestamp}`,
        );
        if (publication)
          validatePinnedPublication(publication, url, options.now);
        const paths = publication
          ? [new URL(publication.datedUrl).pathname]
          : [
              new URL(source.downloadUrl).pathname,
              new URL(source.datedUrl).pathname,
            ];
        const { response, url: downloadUrl } = await request(
          source.downloadUrl,
          {},
          paths,
          options,
        );
        source = {
          ...source,
          downloadUrl,
          fallback: downloadUrl === source.datedUrl,
        };
        try {
          binaryHeaders(response, source.bytes);
        } catch (error) {
          await response.body?.cancel();
          throw error;
        }
        let length = 0;
        const hash = createHash('sha256');
        const inspect = new Transform({
          transform(chunk, _encoding, done) {
            length += chunk.length;
            hash.update(chunk);
            done(
              length > source.bytes
                ? new Error('PBF exceeds published size')
                : null,
              chunk,
            );
          },
        });
        await pipeline(
          Readable.fromWeb(response.body),
          inspect,
          createWriteStream(temporary),
        );
        if (length !== source.bytes)
          throw new Error(`Truncated PBF: ${length}/${source.bytes} bytes`);
        await validatePbfFile(temporary, source.sourceTimestamp, options.now);
        await rename(temporary, outputPath);
        return { ...source, sha256: hash.digest('hex'), cached: false };
      } catch (error) {
        (options.log ?? console.warn)(
          `Geofabrik download attempt ${attempt}/2 ${source.downloadUrl}: ${describeDownloadError(error)}`,
        );
        if (attempt === 2) throw error;
        source =
          publication ??
          (await resolveGeofabrikExtract(url, {
            ...options,
            preferDated: true,
          }));
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
