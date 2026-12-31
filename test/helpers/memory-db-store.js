import { createAppServer } from '../../src/server.js';
export { MemoryDbStore } from '../../src/core/memory-db-store.js';

export async function startTestServer(store, customConfig = {}, serverOptions = {}) {
  const server = createAppServer({ store, customConfig, ...serverOptions });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}
