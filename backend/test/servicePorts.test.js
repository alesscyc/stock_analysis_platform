'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { resolveBackendPort, pythonServeArgs, DEFAULT_PYTHON_SERVICE_URL } = require('../servicePorts');

describe('servicePorts', () => {
  it('defaults the backend to port 3001', () => {
    assert.equal(resolveBackendPort({}), 3001);
    assert.equal(resolveBackendPort({ BACKEND_PORT: '' }), 3001);
  });

  it('honours a valid BACKEND_PORT and rejects junk', () => {
    assert.equal(resolveBackendPort({ BACKEND_PORT: '3101' }), 3101);
    assert.throws(() => resolveBackendPort({ BACKEND_PORT: 'abc' }), /BACKEND_PORT/);
    assert.throws(() => resolveBackendPort({ BACKEND_PORT: '70000' }), /BACKEND_PORT/);
  });

  it('starts the Python service on the host and port the backend calls', () => {
    assert.deepEqual(pythonServeArgs(DEFAULT_PYTHON_SERVICE_URL), ['127.0.0.1', '8000']);
    assert.deepEqual(pythonServeArgs('http://127.0.0.1:8100'), ['127.0.0.1', '8100']);
  });
});
