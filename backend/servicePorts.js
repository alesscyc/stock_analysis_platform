'use strict';

// Ports default to the documented 3001/8000. BACKEND_PORT and
// PYTHON_SERVICE_URL let a second local instance (or a machine where those
// ports are taken) run without editing code.
const DEFAULT_BACKEND_PORT = 3001;
const DEFAULT_PYTHON_SERVICE_URL = 'http://127.0.0.1:8000';

function resolveBackendPort(env) {
  const raw = env.BACKEND_PORT;
  if (raw === undefined || raw === '') return DEFAULT_BACKEND_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`BACKEND_PORT must be an integer from 1 to 65535, got "${raw}"`);
  }
  return port;
}

// Arguments after `serve` so the spawned FastAPI service listens where
// PYTHON_SERVICE_URL says the backend will call it.
function pythonServeArgs(serviceUrl) {
  const url = new URL(serviceUrl);
  return [url.hostname, url.port || (url.protocol === 'https:' ? '443' : '80')];
}

module.exports = { DEFAULT_BACKEND_PORT, DEFAULT_PYTHON_SERVICE_URL, resolveBackendPort, pythonServeArgs };
