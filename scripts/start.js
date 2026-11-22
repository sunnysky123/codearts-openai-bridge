#!/usr/bin/env node
// npm start 入口：环境自检 → 启动转换层（纯 HTTP，无需任何外部二进制）
import '../src/load-env.js';
import { config } from '../src/config.js';
import { bold, dim, green, red } from './ansi.js';

function die(title, lines) {
  console.error('');
  console.error(red(`  ✖ ${title}`));
  console.error('');
  for (const line of lines) console.error(`    ${line}`);
  console.error('');
  process.exit(1);
}

// 1) 上游认证信息
if (!config.ak || !config.sk) {
  die('缺少 CodeArts 认证信息（CODEARTS_CLI_AK / CODEARTS_CLI_SK）', [
    '请在启动前设置环境变量：',
    '',
    green('  export CODEARTS_CLI_AK="你的 AK"'),
    green('  export CODEARTS_CLI_SK="你的 SK"'),
    '',
    dim('  AK/SK 申请：https://codearts.huaweicloud.com/portal/settings/cli-auth'),
    dim('  也可以写在 .env 里（参考 .env.example），但不要提交到代码仓库。'),
  ]);
}

// 2) 入站鉴权 token
if (config.apiKeys.length === 0 && !config.allowNoAuth) {
  die('缺少接口鉴权 token（BRIDGE_API_KEY）', [
    '接口默认强制 Bearer 鉴权，请先生成一个 token：',
    '',
    green('  export BRIDGE_API_KEY="$(openssl rand -hex 24)"'),
    '',
    dim('  客户端调用时带同一个值：Authorization: Bearer <token>'),
    dim('  支持逗号分隔配置多个 token 以便轮换。'),
    dim('  仅本地调试可临时关闭：export BRIDGE_ALLOW_NO_AUTH=1'),
  ]);
}

// 3) 监听端口
if (config.portError) {
  die('监听端口配置有误', [config.portError, '', dim('用 BRIDGE_PORT=8788 指定其他端口')]);
}

const portLabel = config.port === 0 ? '随机端口' : config.port;
console.log('');
console.log(bold('  CodeArts → OpenAI API Bridge'));
console.log(dim(`  upstream https://${config.upstreamHost}${config.upstreamPath}`));
console.log(dim(`  model    ${config.defaultModel}（共 ${config.models.length} 个可选）`));
console.log(
  dim(
    `  listen   http://${config.host}:${portLabel}${config.portSource === 'env' ? ' (from env)' : ''}`,
  ),
);
console.log(
  dim(
    `  auth     ${
      config.apiKeys.length > 0
        ? `bearer (${config.apiKeys.length} key${config.apiKeys.length > 1 ? 's' : ''})`
        : 'disabled（BRIDGE_ALLOW_NO_AUTH=1）'
    }`,
  ),
);
console.log('');

await import('../src/server.js');
