#!/usr/bin/env node
// 环境自检：不需要任何外部二进制，纯 Node 内建能力
import '../src/load-env.js';
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../src/config.js';
import { bold, dim, green, red, yellow } from './ansi.js';

const live = process.argv.includes('--live');
let failed = 0;

const ok = (label, detail = '') => console.log(`  ${green('✔')} ${label}${detail ? '  ' + dim(detail) : ''}`);
const bad = (label, detail = '') => {
  failed += 1;
  console.log(`  ${red('✖')} ${label}${detail ? '  ' + detail : ''}`);
};
const warn = (label, detail = '') => console.log(`  ${yellow('!')} ${label}${detail ? '  ' + detail : ''}`);

console.log('');
console.log(bold('  CodeArts → OpenAI API Bridge 自检'));
console.log('');

// 1) Node 版本（需要内建 fetch）
{
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 18) ok('Node 版本', `v${process.versions.node}`);
  else bad('Node 版本过低', `v${process.versions.node}，需要 >= 18（依赖内建 fetch）`);
}

// 2) 上游凭据
{
  if (config.ak && config.sk) {
    ok('上游凭据', `AK=${config.ak.slice(0, 6)}***  SK=***${config.sk.slice(-4)}`);
    if ((process.env.CODEARTS_CLI_AK || '') !== config.ak) {
      warn('AK 含首尾空白', '已自动 trim，但建议在环境变量里去掉');
    }
  } else {
    bad('上游凭据缺失', '请设置 CODEARTS_CLI_AK / CODEARTS_CLI_SK');
  }
}

// 3) 入站鉴权
{
  if (config.apiKeys.length > 0) {
    ok('接口鉴权 token', `bearer，${config.apiKeys.length} 个 key`);
  } else if (config.allowNoAuth) {
    warn('接口鉴权已关闭', 'BRIDGE_ALLOW_NO_AUTH=1，请勿用于公网');
  } else {
    bad('接口鉴权 token 缺失', '设置 BRIDGE_API_KEY，或 BRIDGE_ALLOW_NO_AUTH=1 临时关闭');
  }
}

// 4) 监听地址可绑定
await new Promise((resolve) => {
  const srv = net.createServer();
  srv.once('error', (err) => {
    if (err.code === 'EADDRINUSE') bad('监听端口已被占用', `${config.host}:${config.port}`);
    else bad('监听地址不可用', `${config.host}:${config.port} → ${err.code}`);
    resolve();
  });
  srv.once('listening', () => {
    const addr = srv.address();
    ok('监听端口可绑定', `${config.host}:${addr.port}`);
    srv.close(() => resolve());
  });
  srv.listen(config.port, config.host);
});

// 5) 上游域名解析
{
  try {
    const { address } = await dns.lookup(config.upstreamHost);
    ok('上游域名解析', `${config.upstreamHost} → ${address}`);
  } catch (err) {
    bad('上游域名解析失败', `${config.upstreamHost}（${err.code || err.message}）`);
  }
}

// 6) 真实调用（可选）
if (live) {
  if (!config.ak || !config.sk) {
    warn('跳过真实调用', '缺少 AK/SK');
  } else {
    const { probe } = await import('../src/upstream.js');
    const started = Date.now();
    const r = await probe([
      { role: 'user', content: '只回复两个字：就绪' },
    ]);
    const ms = Date.now() - started;
    if (r.structured) ok('真实对话测试', `模型 ${config.defaultModel}，耗时 ${(ms / 1000).toFixed(1)}s`);
    else bad('真实对话测试失败', (r.stderr || '').slice(0, 300));
  }
} else {
  console.log(`  ${dim('·')} 真实对话测试未执行，加 --live 可验证签名与模型权限`);
}

console.log('');
if (failed === 0) {
  console.log(`  ${green('全部检查通过')}`);
  console.log('');
} else {
  console.log(`  ${red(`${failed} 项检查未通过`)}`);
  console.log('');
  process.exit(1);
}
