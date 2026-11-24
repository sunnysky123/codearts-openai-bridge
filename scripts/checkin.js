#!/usr/bin/env node
// npm run checkin 入口：领取每日签到活动积分（只读凭据，不启动服务）
import '../src/load-env.js';
import { config } from '../src/config.js';
import { checkin } from '../src/checkin.js';
import { bold, dim, green, red, yellow } from './ansi.js';

if (!config.ak || !config.sk) {
  console.error('');
  console.error(red('  ✖ 缺少 CodeArts 认证信息（CODEARTS_CLI_AK / CODEARTS_CLI_SK）'));
  console.error('');
  console.error(dim('  请先在环境变量或 .env 里配置，参考 README。'));
  process.exit(1);
}

const result = await checkin();

console.log('');
console.log(bold('  CodeArts 每日签到'));
console.log('');
for (const c of result.campaigns) {
  const mark = c.ok ? green('✔') : red('✖');
  console.log(`  ${mark} ${c.title}${dim(`  #${c.campaignId}`)}`);
  console.log(`    ${c.ok ? '' : red(c.message) || ''}${c.ok ? c.message : ''}`);
}
if (!result.campaigns.length) {
  console.log(`  ${yellow('!')} ${result.message}`);
}
console.log('');
if (result.ok) {
  console.log(`  ${green('签到完成')}  ${dim(result.message || '无活动')}`);
} else {
  console.log(`  ${red('签到未完全成功')}  ${result.message}`);
}
console.log('');

process.exit(result.ok ? 0 : 1);
