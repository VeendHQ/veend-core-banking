/**
 * Container health check for every process type (one image, S12): `node dist/healthcheck.js`.
 *
 * HTTP processes are healthy when their liveness endpoint answers 200: `api` on PORT (/health/live),
 * `channel-api` on CHANNEL_API_PORT. Processes without HTTP (worker, clock, report-worker) are healthy
 * while they run, which the container runtime already knows; they report healthy here.
 */

import http from 'node:http';

const type = process.env.PROCESS_TYPE ?? 'api';
const port =
  type === 'api' ? Number(process.env.PORT ?? 8080) : type === 'channel-api' ? Number(process.env.CHANNEL_API_PORT ?? 8081) : undefined;

if (port === undefined) {
  process.exit(0);
} else {
  const req = http.get({ host: '127.0.0.1', port, path: '/health/live', timeout: 2500 }, (res) => {
    res.resume();
    res.on('end', () => process.exit(res.statusCode === 200 ? 0 : 1));
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => process.exit(1));
}
