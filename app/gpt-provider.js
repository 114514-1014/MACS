'use strict';
// Keys are protected using Windows DPAPI and confined to a service-specific environment.
const path = require('path');
const { spawnSync } = require('child_process');

function protect(input, decrypt = false) {
  // 只通过标准输入输出管道交换数据。命令参数、错误消息均不含凭据。
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '$r=[Security.Cryptography.ProtectedData]::' + operation + '($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Console]::Out.Write([Convert]::ToBase64String($r))';
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32','WindowsPowerShell','v1.0','powershell.exe');
  const r = spawnSync(ps, ['-NoLogo','-NoProfile','-NonInteractive','-Command',command],
    { input: input.toString('base64'), windowsHide: true, encoding: 'utf8', timeout: 12000 });
  if (r.error || r.status !== 0 || !r.stdout.trim()) throw new Error('Windows 无法处理 MACS 专用密钥，请检查当前用户或重新设置');
  return Buffer.from(r.stdout.trim(), 'base64');
}

function applyProvider(args, account, env) {
  const id = 'macs_gpt';
  const config = { name: 'MACS GPT', wire_api: 'responses', base_url: account.endpoint, env_key: 'MACS_GPT_API_KEY', requires_openai_auth: false };
  args.push('-c', 'model_provider="' + id + '"');
  for (const [k,v] of Object.entries(config)) args.push('-c', 'model_providers.' + id + '.' + k + '=' + JSON.stringify(v));
  return { ...env, MACS_GPT_API_KEY: account.key };
}

// DeepSeek 和 MiniMax 只为使用专用密钥的子进程构造配置。
function deepSeekEnv(env, account) {
  return { ...env, DEEPSEEK_API_KEY: account.key, DEEPSEEK_BASE_URL: account.endpoint + '/anthropic' };
}

// MiniMax Code 的 custom_provider 按配置中的变量引用取值，单独设置 MINIMAX_API_KEY 不生效。
// 这份配置只包含当前 MACS 的两个模型和环境变量名，不复制用户配置、登录态或密钥。
const miniMaxLimits = { 'MiniMax-M4': 262144, 'MiniMax-M3.1-Flash': 524288 };
const miniMaxModels = Object.fromEntries(Object.entries(miniMaxLimits).map(([name, output]) => [name, {
  name, configuration_source: 'discovered', enabled: true, attachment: true,
  modalities: { input: ['text', 'image'], output: ['text'] },
  limit: { context: 1000000, output }, reasoning: true,
  thinking: { effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'] }
}]));
// 不把专用连接的服务端原文、stderr 或可能含有密钥片段的诊断信息拼到群聊中。
function providerError(name, detail) {
  if (/401|403|unauthori[sz]ed|invalid.?api.?key|authentication|credential|鉴权|认证/i.test(detail))
    return new Error(name + ' 身份验证失败，请检查专用密钥和模型权限');
  if (/429|quota|rate.limit|insufficient|balance|余额|限流/i.test(detail))
    return new Error(name + ' 额度不足或请求受限，请检查余额和限流');
  if (/timeout|timed out|超时/i.test(detail)) return new Error(name + ' 请求超时');
  return new Error(name + ' 请求失败，请检查专用密钥、模型和网络连接');
}

function redact(text, account) {
  return account ? text.split(account.key).join('[已隐藏]') : text;
}

module.exports = {protect,miniMaxModels,applyProvider,deepSeekEnv,providerError,redact};

