#!/usr/bin/env node
/**
 * 用 DSH 自带的 @deepseek-ai/dsh-tools 校验工具 schema（不装载插件、不改 profile）。
 * 用法：node scripts/validate-tools.mjs <dsh 安装目录>   （或设环境变量 DSH_ROOT）
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createToolDefinitions } from '../src/tools/definitions.js';

const dshRoot = process.argv[2] || process.env.DSH_ROOT || '';
if (!dshRoot) {
  console.error('用法：node scripts/validate-tools.mjs <dsh 安装目录>（或设环境变量 DSH_ROOT）');
  process.exit(2);
}
const toolsLib = path.join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js');
if (!fs.existsSync(toolsLib)) {
  console.error(`找不到 ${toolsLib}；请确认 DSH 安装目录是否正确`);
  process.exit(2);
}
const { assertSupportedJsonSchema } = await import(pathToFileURL(toolsLib).href);

const fakeCtx = { ownerConfig: { ownerId: 'local', ownerMap: {} }, getService: () => null };
const defs = createToolDefinitions(fakeCtx);
let invalid = 0;
for (const def of defs) {
  try {
    if (!def.name || typeof def.description !== 'string') throw new Error('缺少 name/description');
    if (typeof def.execute !== 'function') throw new Error('缺少 execute');
    if (!def.output || typeof def.output.render !== 'function') throw new Error('缺少 output.render');
    assertSupportedJsonSchema(def.parameters);
    assertSupportedJsonSchema(def.output.schema);
  } catch (error) {
    invalid += 1;
    console.error(`FAIL ${def.name}: ${error?.message ?? error}`);
  }
}
console.log(`\n${defs.length} tools, ${invalid} invalid`);
process.exit(invalid ? 1 : 0);
