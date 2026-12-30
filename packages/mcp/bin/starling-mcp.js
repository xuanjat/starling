#!/usr/bin/env node
import { main } from '../src/server.js';

main().then(() => process.exit(0)).catch((e) => {
  const missing = e && e.code === 'ERR_MODULE_NOT_FOUND' && /modelcontextprotocol/.test(String(e.message));
  process.stderr.write(missing ? 'starling-mcp: 缺少依赖 @modelcontextprotocol/sdk，请在 packages/mcp 目录执行 npm install --no-audit --no-fund\n' : 'starling-mcp: ' + (e && e.stack ? e.stack : String(e)) + '\n');
  process.exit(1);
});
