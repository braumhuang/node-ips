#!/usr/bin/env node
/**
 * ============================================================================
 *  node-ips —— 中间代理服务器（IPS：Intermediate Proxy Server）
 * ============================================================================
 *  基于 eooce/node-ws 精简重写（遵循 GPL-3.0 开源协议）：
 *    1. 仅保留 VLESS 与 Trojan 双协议，移除 Shadowsocks 协议；
 *    2. 移除哪吒（NEZHA）探针相关全部逻辑，项目更纯粹、更精简；
 *    3. 支持 Node.js >= 24 内置的 process.loadEnvFile() 读取 .env 配置文件，
 *       同时兼容“只能在网站后台添加环境变量”的 PaaS 平台（未找到 .env 时
 *       自动回落到平台注入的环境变量）；
 *    4. 函数按职责拆分，并补充详细的中文注释，方便学习与二次开发；
 *    5. 支持 HTTPS（TLS_ENABLE / TLS_KEY_PATH / TLS_CRT_PATH），可直接加载
 *       Cloudflare Origin CA 签发的免费证书，配合 Cloudflare 代理（Full strict）使用；
 *    6. 订阅链接显式携带 alpn=http/1.1（WebSocket 必须走 HTTP/1.1，避免经 Cloudflare
 *       时被协商成 h2 导致握手失败）。
 *
 *  工作流程：
 *    浏览器访问  /              -> 返回 index.html 伪装网页；
 *    客户端访问  /${WSPATH}     -> 升级为 WebSocket，按首个报文的特征自动
 *                                  识别 VLESS / Trojan 协议并中转 TCP 流量；
 *    客户端访问  /${SUB_PATH}   -> 返回 Base64 编码的订阅内容（共 2 个节点：
 *                                  VLESS 节点 + Trojan 节点）。
 * ============================================================================
 */

'use strict';

/* ============================== 一、依赖引入 ============================== */

const http = require('http');   // 创建 HTTP 服务（承载伪装网页 / 订阅 / WebSocket 升级）
const https = require('https'); // TLS_ENABLE=true 时创建 HTTPS 服务
const fs = require('fs');       // 读取 index.html 伪装页面、TLS 证书与低版本 Node 的 .env 兜底解析
const path = require('path');   // 拼接文件绝对路径
const crypto = require('crypto'); // 计算 Trojan 密码的 SHA224 摘要 / 校验 TLS 证书与私钥
const net = require('net');     // 建立到目标站点的 TCP 连接（流量中转）
const dns = require('dns').promises; // 系统解析器（/etc/resolv.conf）解析目标域名，IPv6 优先
const axios = require('axios'); // 请求国家代码接口 / 公网 IP 接口 / DoH 兜底解析接口
const { WebSocket, createWebSocketStream } = require('ws'); // WebSocket 服务端与双向流桥接

/* ============================== 二、配置加载 ============================== */

/**
 * 加载运行配置（.env 文件 + 环境变量），返回配置来源的描述字符串。
 *
 * 优先级说明（与 Node 内置行为一致）：
 *   平台后台注入的环境变量 > 项目根目录 .env 文件 > 代码中的默认值。
 *   即：process.loadEnvFile() 不会覆盖已经存在的环境变量，
 *   因此本地 .env 与平台后台配置可以共存，互不冲突。
 *
 * 兼容性说明：
 *   - Node.js >= 21.7（本项目要求 >= 24）具备 process.loadEnvFile()，
 *     直接加载项目根目录的 .env 文件；
 *   - 若 .env 文件不存在（例如部分 PaaS 平台只能在其网站后台添加环境变量），
 *     则直接使用平台注入的环境变量，不会报错退出；
 *   - 若 Node 版本过低没有 loadEnvFile 方法，则使用内置的手动解析兜底，
 *     保证低版本 Node 也能读取 .env。
 *
 * @returns {string} 配置来源描述，用于启动日志展示
 */
function loadEnvConfig() {
  const envPath = path.join(__dirname, '.env'); // .env 固定放在项目根目录（与 index.js 同级）

  // 情况一：项目根目录存在 .env 文件
  if (fs.existsSync(envPath)) {
    if (typeof process.loadEnvFile === 'function') {
      try {
        process.loadEnvFile(envPath); // Node.js 内置能力，一行完成加载
        return `本地 .env 文件（${envPath}）`;
      } catch (err) {
        // .env 内容格式异常时回落到平台环境变量，保证服务不被配置文件拖垮
        return '平台注入的环境变量（.env 文件解析失败，已忽略）';
      }
    }
    parseEnvFileManually(envPath); // 低版本 Node 没有内置 loadEnvFile，走手动解析兜底
    return `本地 .env 文件（${envPath}，低版本 Node 兼容模式）`;
  }

  // 情况二：没有 .env 文件（常见于 PaaS 平台只能在网站后台配置环境变量）
  return '平台注入的环境变量（未找到本地 .env 文件）';
}

/**
 * 手动解析 .env 文件（仅在没有 process.loadEnvFile 的低版本 Node 上使用）。
 * 行为尽量与内置实现保持一致：跳过注释与空行、去除成对引号、
 * 已存在的环境变量（平台注入）优先，不被 .env 中的同名变量覆盖。
 *
 * @param {string} envPath .env 文件的绝对路径
 */
function parseEnvFileManually(envPath) {
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue; // 跳过空行 / 注释 / 非法行
      const eqIndex = trimmed.indexOf('='); // 按第一个等号切分键值，值本身允许包含等号
      const key = trimmed.slice(0, eqIndex).trim();
      let value = trimmed.slice(eqIndex + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1); // 去除成对的单引号 / 双引号
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = value; // 不覆盖平台注入的环境变量
      }
    }
  } catch (err) {
    // 读取或解析失败时静默忽略，后续按默认值运行
  }
}

// 启动前先加载 .env，再读取最终配置
const CONFIG_SOURCE = loadEnvConfig();

/**
 * 从环境变量中读取全部配置项并补充默认值。
 *
 * 可用配置项（对应 .env.example）：
 *   TLS_ENABLE  - 是否启用 HTTPS（true / false），默认关闭
 *   TLS_KEY_PATH - TLS 私钥文件路径（TLS_ENABLE=true 时必填）
 *   TLS_CRT_PATH - TLS 证书文件路径（TLS_ENABLE=true 时必填）
 *   UUID     - 用户 ID，VLESS 的 uuid，同时充当 Trojan 的连接密码
 *   PORT     - HTTP(S) / WebSocket 监听端口
 *   DOMAIN   - 节点域名（留空或为占位域名时，自动获取公网 IP 直连）
 *   SUB_PATH - 订阅路径（访问 http(s)://域名/SUB_PATH 获取订阅）
 *   NAME     - 节点名称前缀（订阅节点名格式：NAME-国家代码-协议）
 *   WSPATH   - WebSocket 连接路径（留空时默认取 UUID 前 8 位）
 */
function readConfig() {
  const UUID = process.env.UUID || '5efabea4-f6d4-91fd-b8f0-17e004c89c60'; // 用户 ID（VLESS uuid / Trojan 密码）
  return Object.freeze({
    TLS_ENABLE: parseBool(process.env.TLS_ENABLE),               // 是否启用 HTTPS，默认 false
    TLS_KEY_PATH: (process.env.TLS_KEY_PATH || '').trim(),       // TLS 私钥路径，启用 HTTPS 时必填
    TLS_CRT_PATH: (process.env.TLS_CRT_PATH || '').trim(),       // TLS 证书路径，启用 HTTPS 时必填
    UUID,
    PORT: Number(process.env.PORT) || 3000,              // 监听端口，默认 3000
    DOMAIN: (process.env.DOMAIN || '').trim(),           // 节点域名，留空则自动获取公网 IP
    SUB_PATH: (process.env.SUB_PATH || 'sub').replace(/^\/+/, '') || 'sub', // 订阅路径，默认 sub（去掉误填的起始斜杠）
    NAME: (process.env.NAME || '').trim(),               // 节点名称前缀，可留空
    WSPATH: (process.env.WSPATH || UUID.slice(0, 8)).replace(/^\/+/, '') || UUID.slice(0, 8), // WS 路径，默认取 UUID 前 8 位
  });
}

const CONFIG = readConfig();

/* ============================== 三、派生常量与运行时状态 ============================== */

// 去掉连字符后的 32 位十六进制 UUID，用于逐字节比对 VLESS 握手报文中的用户 ID
const UUID_HEX = CONFIG.UUID.replace(/-/g, '');

// Trojan 协议使用 SHA224(密码) 的十六进制摘要（56 字符）比对握手报文，密码即 UUID 本身
const TROJAN_PASSWORD_HASH = crypto.createHash('sha224').update(CONFIG.UUID).digest('hex');

// DOMAIN 的占位值：等于该值视为“未配置域名”
const DOMAIN_PLACEHOLDER = 'your-domain.com';

// Cloudflare 代理支持的 HTTPS 端口：TLS 由 node-ips 自己终止（TLS_ENABLE=true）且配置了 DOMAIN 时，
// 只有这些监听端口能被 Cloudflare 直接回源，订阅按实际监听端口下发；其余端口一律下发 443
const CLOUDFLARE_HTTPS_PORTS = [443, 2053, 2083, 2087, 2096, 8443];

// 获取公网 IP 失败时的兜底节点地址（提醒使用者去配置 DOMAIN）
const FALLBACK_ADDRESS = 'change-your-domain.com';

// 测速网站域名黑名单：拦截客户端对测速网站的请求，
// 避免大流量测速把托管平台（PaaS）的节点打爆或触发封号
const BLOCKED_DOMAINS = [
  'speedtest.net', 'fast.com', 'speedtest.cn', 'speed.cloudflare.com', 'speedof.me',
  'testmy.net', 'bandwidth.place', 'speed.io', 'librespeed.org', 'speedcheck.org',
];

// 系统 DNS 解析失败时使用的 DNS over HTTPS（DoH）兜底服务列表：按顺序尝试，
// 用于部分平台禁用系统 DNS 的环境。查询顺序与系统 DNS 一致：AAAA（IPv6）优先、其次 A（IPv4）
const DNS_OVER_HTTPS_SERVERS = [
  { name: 'Google',     url: 'https://dns.google/resolve' },
  { name: 'Cloudflare', url: 'https://cloudflare-dns.com/dns-query' },
];

// 每次 DoH 兜底请求的超时（毫秒）。兜底只在系统 DNS 不可用时触发，不宜让客户端久等
const DOH_TIMEOUT_MS = 3000;

/**
 * 节点对外信息（首个订阅请求到达时确定并缓存）：
 *   country - 服务器所处国家的两位国家代码（如 FR、US）
 *   address - 对外的节点地址（域名或公网 IP）
 *   port    - 对外的节点端口
 *   tls     - 是否启用 TLS（'tls' | 'none'）
 *   insecure - 是否在节点链接中附加 allowInsecure=1（证书无法被客户端校验时为 true）
 */
const nodeInfo = { country: '', address: '', port: 443, tls: 'tls', insecure: false };

/* ============================== 四、通用工具函数 ============================== */

/**
 * 把环境变量的值解析为布尔值（兼容 true / false / 1 / 0 / yes / no / on / off，不区分大小写）。
 *
 * @param {string|undefined} value 环境变量原始值
 * @returns {boolean}
 */
function parseBool(value) {
  return /^(true|1|yes|on)$/i.test(String(value || '').trim());
}

/**
 * 判断主机名是否命中测速域名黑名单。
 * 支持完全匹配与子域名匹配（如 speed.test.speedtest.net）。
 *
 * @param {string} host 目标主机名（域名或 IP）
 * @returns {boolean} true 表示已命中黑名单，需要拦截
 */
function isBlockedDomain(host) {
  if (!host) return false;
  const hostLower = String(host).toLowerCase();
  return BLOCKED_DOMAINS.some((blocked) => hostLower === blocked || hostLower.endsWith('.' + blocked));
}

/**
 * 判断字符串是否为合法的 IPv4 地址。
 *
 * @param {string} host 待判断的字符串
 * @returns {boolean}
 */
function isIPv4(host) {
  return /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d?\d)$/.test(host);
}

/**
 * 从报文中按大端序读取一段 IPv6 地址（16 字节 -> 8 组十六进制）。
 *
 * @param {Buffer} msg   握手报文
 * @param {number} start IPv6 字段的起始偏移
 * @returns {string} 形如 "2001:db8:0:0:0:0:0:1" 的 IPv6 字符串
 */
function readIPv6(msg, start) {
  const groups = [];
  for (let i = 0; i < 8; i++) {
    groups.push(msg.readUInt16BE(start + i * 2).toString(16));
  }
  return groups.join(':');
}

/**
 * 解析目标域名（VLESS / Trojan 流量中转前调用），返回可直接连接的 IP 地址。
 *
 * 解析策略：
 *   1. IPv4 / IPv6 字面地址无需 DNS 解析，直接返回；
 *   2. 使用系统 DNS（即 /etc/resolv.conf，经 getaddrinfo），IPv6 优先：
 *      - 纯 IPv6 + DNS64 / NAT64 的 VPS 上，由 DNS64 合成的 AAAA 记录只有系统解析器能拿到
 *        （DoH 只会返回真实的 A / AAAA 记录，不做合成），所以必须以系统 DNS 为准，
 *        否则会拿到一个 IPv4 地址而在纯 IPv6 主机上连不出去；
 *      - 有原生 IPv6 或 DNS64 合成的 IPv6 地址时优先使用，没有时才退回 IPv4；
 *   3. 系统 DNS 解析失败（例如平台禁用了系统 DNS）时，才用 DoH 兜底，同样 AAAA 优先、其次 A。
 *
 * @param {string} host 待解析的域名或 IP 字面地址
 * @returns {Promise<string>} 解析出的 IP 地址（IPv6 或 IPv4）
 */
async function resolveHost(host) {
  // IP 字面地址直接返回
  if (net.isIP(host)) return host;

  // 使用系统 DNS，优先 IPv6
  let records;
  try {
    records = await dns.lookup(host, { all: true, order: 'ipv6first' });
  } catch (err) {
    // 系统 DNS 解析失败：改用 DoH 兜底（AAAA 优先、其次 A）
    return resolveHostViaDoh(host);
  }

  // 优先原生 IPv6 或 DNS64 合成 IPv6
  const ipv6 = records.find((r) => r.family === 6);
  if (ipv6) return ipv6.address;

  // 没有 IPv6 时才尝试 IPv4
  const ipv4 = records.find((r) => r.family === 4);
  if (ipv4) return ipv4.address;

  throw new Error(`无法解析目标域名: ${host}`);
}

/**
 * DoH 兜底解析：依次查询 AAAA（IPv6）与 A（IPv4），有结果即返回；所有查询都失败时抛出异常。
 *
 * @param {string} host 待解析的域名
 * @returns {Promise<string>}
 */
async function resolveHostViaDoh(host) {
  const queryTypes = [
    { name: 'AAAA', code: 28 },
    { name: 'A', code: 1 },
  ];
  for (const query of queryTypes) {
    for (const server of DNS_OVER_HTTPS_SERVERS) {
      try {
        const res = await axios.get(server.url, {
          timeout: DOH_TIMEOUT_MS,
          headers: { Accept: 'application/dns-json' },
          params: { name: host, type: query.name },
        });
        const answer = res.data && Array.isArray(res.data.Answer) ? res.data.Answer : [];
        const record = answer.find((item) => item.type === query.code && item.data);
        if (record) return record.data;
      } catch (err) {
        // 当前 DoH 服务失败，继续尝试下一个
      }
    }
  }
  throw new Error(`所有 DoH 服务均无法解析域名: ${host}`);
}

/* ============================== 五、节点信息探测 ============================== */

/**
 * 获取服务器所处国家的两位国家代码（订阅节点名的“国家”部分）。
 * 依次尝试两个 IP 归属地接口，全部失败时返回 UNKNOWN。
 *
 * @returns {Promise<string>} 大写的国家代码，如 FR / US / UNKNOWN
 */
async function fetchCountryCode() {
  // 首选：api.ip.sb（返回 JSON，包含 country_code 字段）
  try {
    const res = await axios.get('https://api.ip.sb/geoip', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 3000,
    });
    const code = String((res.data && res.data.country_code) || '').trim().toUpperCase();
    if (code) return code;
  } catch (err) {
    // 接口失败，继续尝试备用接口
  }
  // 备用：ip-api.com（返回 JSON，包含 countryCode 字段）
  try {
    const res = await axios.get('http://ip-api.com/json', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 3000,
    });
    const code = String((res.data && res.data.countryCode) || '').trim().toUpperCase();
    if (code) return code;
  } catch (err) {
    // 备用接口也失败
  }
  return 'UNKNOWN';
}

/**
 * 解析节点对外的地址 / 端口 / TLS 模式：
 *   1. 已配置有效 DOMAIN      -> 使用域名 + TLS（推荐，可套 CDN）；
 *        - TLS 由 node-ips 自己终止（TLS_ENABLE=true）时，若 PORT 是 Cloudflare 支持的
 *          HTTPS 端口则下发 PORT，否则下发 443；
 *        - 其余情况（TLS 由 CDN / 反向代理终止）固定下发 443；
 *   2. 未配置 DOMAIN + TLS   -> 自动获取公网 IP，下发 IP + PORT + TLS；由于 Cloudflare
 *        Origin 证书不被客户端直接信任，节点需附加 allowInsecure=1（仅供临时使用，
 *        正式使用请配置 DOMAIN 并走 Cloudflare 代理）；
 *   3. 未配置 DOMAIN、无 TLS  -> 自动获取公网 IP 直连，不启用 TLS，端口为监听端口；
 *   4. 获取公网 IP 失败       -> 使用兜底域名，提醒使用者配置 DOMAIN。
 *
 * @returns {Promise<{address: string, port: number, tls: string, insecure: boolean}>}
 */
async function resolveNodeAddress() {
  const tlsEnabled = CONFIG.TLS_ENABLE;
  // 情况 1：配置了有效域名（非空且非占位值）
  if (CONFIG.DOMAIN && CONFIG.DOMAIN !== DOMAIN_PLACEHOLDER) {
    const port = tlsEnabled && CLOUDFLARE_HTTPS_PORTS.includes(CONFIG.PORT) ? CONFIG.PORT : 443;
    return { address: CONFIG.DOMAIN, port, tls: 'tls', insecure: false };
  }
  // 情况 2 / 3：未配置域名，尝试自动获取公网 IPv4 直连
  let publicIp = '';
  try {
    const res = await axios.get('https://api-ipv4.ip.sb/ip', { timeout: 5000 });
    const ip = String(res.data).trim();
    if (isIPv4(ip)) publicIp = ip;
  } catch (err) {
    // 获取公网 IP 失败，走兜底
  }
  if (publicIp) {
    return tlsEnabled
      ? { address: publicIp, port: CONFIG.PORT, tls: 'tls', insecure: true }
      : { address: publicIp, port: CONFIG.PORT, tls: 'none', insecure: false };
  }
  // 情况 4：兜底占位域名
  return { address: FALLBACK_ADDRESS, port: 443, tls: 'tls', insecure: false };
}

/**
 * 初始化节点对外信息（国家代码 + 地址/端口/TLS），只在首次订阅时探测一次。
 * 若国家代码或地址探测失败（得到 UNKNOWN / 兜底域名），下次订阅会重试探测。
 */
async function initNodeInfo() {
  if (nodeInfo.country && nodeInfo.country !== 'UNKNOWN' && nodeInfo.address && nodeInfo.address !== FALLBACK_ADDRESS) {
    return; // 信息完整且有效，直接使用缓存
  }
  // 国家代码与公网地址两个探测互相独立，并行发起以缩短订阅响应时间
  const [country, address] = await Promise.all([fetchCountryCode(), resolveNodeAddress()]);
  nodeInfo.country = country;
  nodeInfo.address = address.address;
  nodeInfo.port = address.port;
  nodeInfo.tls = address.tls;
  nodeInfo.insecure = address.insecure;
}

/* ============================== 六、订阅生成 ============================== */

/**
 * 生成单个节点的分享链接（vless://... 或 trojan://...）。
 * 两协议共用 WebSocket 传输层，路径为 /${WSPATH}。
 *
 * @param {'vless'|'trojan'} protocol 协议类型
 * @param {string} nodeName 节点名称（格式：NAME-国家代码-协议，全大写）
 * @returns {string} 节点分享链接
 */
function buildNodeUrl(protocol, nodeName) {
  const { address, port, tls, insecure } = nodeInfo;
  const extraParams = protocol === 'vless' ? 'encryption=none' : ''; // VLESS 需要固定 encryption=none
  const query = [
    extraParams,
    `security=${tls}`,        // TLS 模式：tls 或 none
    `sni=${address}`,         // TLS SNI，填节点地址
    'fp=chrome',              // TLS 指纹伪装为 Chrome
    tls === 'tls' ? 'alpn=http%2F1.1' : '', // WebSocket 必须走 HTTP/1.1：Chrome 指纹默认宣告 h2，经 Cloudflare 可能被协商成 h2 导致握手失败
    'type=ws',                // 传输层：WebSocket
    `host=${address}`,        // WS 请求 Host 头
    `path=%2F${CONFIG.WSPATH}`, // WS 路径（%2F 即 "/"）
    insecure ? 'allowInsecure=1' : '', // 证书无法被客户端校验时（直连 IP 使用 Origin 证书）跳过校验
  ].filter(Boolean).join('&');
  // 节点名做 URL 编码，避免名称中的特殊字符破坏链接格式
  return `${protocol}://${CONFIG.UUID}@${address}:${port}?${query}#${encodeURIComponent(nodeName)}`;
}

/**
 * 生成完整的订阅内容：VLESS + Trojan 共 2 个节点，Base64 编码后返回。
 * 节点命名规则：NAME-国家代码-协议（全大写），例如 VPS-FR-VLESS / VPS-FR-TROJAN；
 * NAME 未配置时省略前缀，例如 FR-VLESS / FR-TROJAN。
 *
 * @returns {Promise<string>} Base64 编码的订阅内容
 */
async function buildSubscription() {
  await initNodeInfo(); // 确保节点信息（国家代码、地址等）已就绪
  const baseName = (CONFIG.NAME ? `${CONFIG.NAME}-${nodeInfo.country}` : nodeInfo.country).toUpperCase();
  const vlessUrl = buildNodeUrl('vless', `${baseName}-VLESS`);
  const trojanUrl = buildNodeUrl('trojan', `${baseName}-TROJAN`);
  // 每行一个节点链接，整体 Base64 编码（通用订阅格式）
  return Buffer.from([vlessUrl, trojanUrl].join('\n')).toString('base64');
}

/* ============================== 七、TLS / HTTPS ============================== */

/**
 * 判断域名是否被证书的 SubjectAltName 覆盖（支持精确匹配与单层通配符 *.example.com）。
 *
 * @param {string} domain 待检查的域名
 * @param {string} sanText x509.subjectAltName 返回的字符串，形如 "DNS:example.com, DNS:*.example.com"
 * @returns {boolean}
 */
function isCoveredBySan(domain, sanText) {
  const target = domain.toLowerCase();
  return String(sanText || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.toUpperCase().startsWith('DNS:'))
    .some((item) => {
      const san = item.slice(4).toLowerCase();
      if (!san.startsWith('*.')) return san === target; // 精确匹配
      const base = san.slice(2);                        // 通配符只覆盖一级子域
      const label = target.slice(0, -base.length - 1);
      return label !== '' && label.indexOf('.') === -1 && target.endsWith('.' + base);
    });
}

/**
 * 加载 TLS 私钥与证书，返回 https.createServer 所需的 options（TLS_ENABLE=true 时在启动前调用）。
 *
 * 任何一步失败都打印原因并以退出码 1 退出，不做“静默回落到 HTTP”：
 * 客户端按 https 连接，回落只会让问题更难排查。检查项：
 *   1. TLS_KEY_PATH / TLS_CRT_PATH 都已配置；
 *   2. 两个文件可读（权限不足是最常见的失败原因，参见 README「HTTPS（Cloudflare 免费证书）」）；
 *   3. 私钥是合法且未加密的 PEM 私钥，证书是合法的 PEM 证书；
 *   4. 私钥与证书匹配（不匹配时 Node 要到 listen 阶段才报错，这里提前拦截）；
 *   5. 打印证书主体 / 签发者 / 有效期，证书过期、即将过期或不包含 DOMAIN 时给出警告（仍继续启动）。
 *
 * @returns {{key: string, cert: string}}
 */
function loadTlsOptions() {
  const fail = (msg) => {
    console.error(`\n[TLS] ${msg}`);
    console.error('[TLS] HTTPS 无法启用，进程退出。请检查 TLS_ENABLE / TLS_KEY_PATH / TLS_CRT_PATH 配置，');
    console.error('[TLS] 或参考 README「HTTPS（Cloudflare 免费证书）」一节排查。\n');
    process.exit(1);
  };

  const keyPath = CONFIG.TLS_KEY_PATH;
  const crtPath = CONFIG.TLS_CRT_PATH;
  if (!keyPath || !crtPath) {
    fail('TLS_ENABLE=true 时必须同时配置 TLS_KEY_PATH（私钥文件）与 TLS_CRT_PATH（证书文件）');
  }

  let key;
  let cert;
  try {
    key = fs.readFileSync(keyPath, 'utf8');
  } catch (err) {
    fail(`无法读取私钥文件 ${keyPath}：${err.message}`);
  }
  try {
    cert = fs.readFileSync(crtPath, 'utf8');
  } catch (err) {
    fail(`无法读取证书文件 ${crtPath}：${err.message}`);
  }

  if (/-----BEGIN (?:ENCRYPTED|RSA ENCRYPTED|EC ENCRYPTED) PRIVATE KEY-----/.test(key)) {
    fail(`不支持带密码的私钥（${keyPath}），请改为使用未加密的私钥`);
  }

  let privateKey;
  let x509;
  try {
    privateKey = crypto.createPrivateKey(key); // 同时校验私钥内容是否合法
  } catch (err) {
    fail(`私钥文件 ${keyPath} 不是合法的 PEM 私钥：${err.message}`);
  }
  try {
    x509 = new crypto.X509Certificate(cert);
  } catch (err) {
    fail(`证书文件 ${crtPath} 不是合法的 PEM 证书：${err.message}`);
  }

  // 比较公钥：由私钥导出的公钥与证书中的公钥必须一致（RSA / ECC 均适用）
  const publicKeyFromKey = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const publicKeyFromCert = x509.publicKey.export({ type: 'spki', format: 'der' });
  if (!publicKeyFromKey.equals(publicKeyFromCert)) {
    fail(`私钥 ${keyPath} 与证书 ${crtPath} 不匹配，请确认两个文件来自同一张证书`);
  }

  // 证书信息与有效期提示（DN 默认为多行显示，这里压成一行便于日志阅读）
  const oneLine = (dn) => String(dn || '').replace(/\n/g, ', ').replace(/\s+/g, ' ').trim();
  console.log('------------------------------------------------');
  console.log('  TLS 证书已加载');
  console.log(`  证书文件 : ${crtPath}`);
  console.log(`  私钥文件 : ${keyPath}`);
  console.log(`  证书主体 : ${oneLine(x509.subject)}`);
  console.log(`  签发者   : ${oneLine(x509.issuer)}`);
  console.log(`  覆盖域名 : ${String(x509.subjectAltName || '(无 SAN)').replace(/\n/g, ', ')}`);
  console.log(`  有效期至 : ${x509.validTo}`);
  console.log('------------------------------------------------');

  const msLeft = Date.parse(x509.validTo) - Date.now();
  if (Number.isNaN(msLeft)) {
    console.warn('[TLS] 警告：无法解析证书有效期，请确认证书文件内容完整');
  } else if (msLeft <= 0) {
    console.warn(`[TLS] 警告：证书已于 ${x509.validTo} 过期，Cloudflare（Full strict 模式）将拒绝回源，请尽快更换证书`);
  } else if (msLeft < 30 * 24 * 60 * 60 * 1000) {
    console.warn(`[TLS] 警告：证书将于 ${x509.validTo} 过期（不足 30 天），请及时更换`);
  }
  const domain = CONFIG.DOMAIN && CONFIG.DOMAIN !== DOMAIN_PLACEHOLDER ? CONFIG.DOMAIN : '';
  if (domain && !isCoveredBySan(domain, x509.subjectAltName)) {
    console.warn(`[TLS] 警告：证书的覆盖域名中不包含 DOMAIN=${domain}，走 Cloudflare（Full strict 模式）时会校验失败`);
  }

  return { key, cert };
}

/* ============================== 八、HTTP 服务 ============================== */

/**
 * 创建 HTTP / HTTPS 服务并分发路由（TLS_ENABLE=true 时传入 tlsOptions 以创建 HTTPS 服务）：
 *   GET /                 -> 返回 index.html 伪装网页
 *   GET /${SUB_PATH}      -> 返回 Base64 订阅内容（2 个节点）
 *   其他                  -> 404
 *
 * @param {{key: string, cert: string}|null} tlsOptions TLS 私钥与证书，null 表示创建 HTTP 服务
 * @returns {http.Server|https.Server} 服务实例（WebSocket 服务会挂载在其上）
 */
function createHttpServer(tlsOptions) {
  const handler = (req, res) => {
    const pathname = (req.url || '/').split('?')[0]; // 去掉查询参数后再匹配路径
    if (pathname === '/') {
      serveHomePage(res);
    } else if (pathname === `/${CONFIG.SUB_PATH}`) {
      serveSubscription(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found\n');
    }
  };
  return tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
}

/**
 * 返回 index.html 伪装页面；文件缺失时返回简单的占位文本。
 *
 * @param {http.ServerResponse} res HTTP 响应对象
 */
function serveHomePage(res) {
  fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (err, content) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(err ? 'Hello world!' : content);
  });
}

/**
 * 返回订阅内容（Base64 编码的 2 个节点链接）。
 *
 * @param {http.ServerResponse} res HTTP 响应对象
 */
async function serveSubscription(res) {
  try {
    const subscription = await buildSubscription();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(subscription + '\n');
  } catch (err) {
    // 探测国家代码 / 公网 IP 失败等异常情况下，返回 500 避免下发残缺订阅
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Failed to build subscription\n');
  }
}

/* ============================== 九、VLESS 协议处理 ============================== */

/**
 * 判断首个报文是否符合 VLESS 握手特征：
 *   报文结构：[1 字节版本号(固定 0)] [16 字节 UUID] [附加信息] ...
 *   版本号为 0 且 UUID 与配置一致才认定为 VLESS 连接。
 *
 * @param {Buffer} msg 首个报文
 * @returns {boolean}
 */
function isVlessRequest(msg) {
  if (!Buffer.isBuffer(msg) || msg.length <= 17 || msg[0] !== 0x00) return false;
  const id = msg.slice(1, 17); // 提取报文中的 16 字节用户 ID
  return id.every((byte, i) => byte === parseInt(UUID_HEX.substr(i * 2, 2), 16));
}

/**
 * 解析 VLESS 握手报文头部。
 *   报文结构：[版本号 1B][UUID 16B][附加信息长度 1B][附加信息 N B]
 *             [命令 1B][端口 2B][目标类型 1B][目标地址][首包数据...]
 *
 * @param {Buffer} msg 首个报文
 * @returns {{host: string, port: number, payload: Buffer}|null} 解析失败返回 null
 */
function parseVlessHeader(msg) {
  try {
    // 17 字节固定头（版本号 + UUID）之后紧跟“附加信息长度”，再跳过附加信息与命令字节，
    // 即得到端口字段的位置：17 + 1(长度字节) + N(附加信息) + 1(命令) = N + 19
    let offset = msg.readUInt8(17) + 19;
    const port = msg.readUInt16BE(offset);
    offset += 2;
    const atyp = msg.readUInt8(offset); // 目标地址类型：1=IPv4，2=域名，3=IPv6（VLESS 的编号与 SOCKS 不同）
    offset += 1;
    let host;
    if (atyp === 1) {
      host = msg.slice(offset, offset + 4).join('.'); // 4 字节 IPv4
      offset += 4;
    } else if (atyp === 2) {
      const hostLen = msg.readUInt8(offset);          // 1 字节域名长度
      host = msg.slice(offset + 1, offset + 1 + hostLen).toString();
      offset += 1 + hostLen;
    } else if (atyp === 3) {
      host = readIPv6(msg, offset);                   // 16 字节 IPv6
      offset += 16;
    } else {
      return null; // 未知地址类型
    }
    return { host, port, payload: msg.slice(offset) }; // 剩余部分为首包数据，直接发给目标
  } catch (err) {
    return null;
  }
}

/**
 * 处理 VLESS 连接：校验、回应握手、并中转流量。
 *
 * @param {WebSocket} ws WebSocket 连接
 * @param {Buffer} msg 首个报文
 */
function handleVless(ws, msg) {
  const header = parseVlessHeader(msg);
  if (!header || !header.host) {
    ws.close();
    return;
  }
  if (isBlockedDomain(header.host)) {
    ws.close(); // 目标命中测速域名黑名单，直接断开
    return;
  }
  ws.send(new Uint8Array([0x00, 0x00])); // 回应 VLESS 响应帧：版本号 0 + 附加信息长度 0
  forwardTraffic(ws, header.host, header.port, header.payload);
}

/* ============================== 十、Trojan 协议处理 ============================== */

/**
 * 判断首个报文是否符合 Trojan 握手特征：
 *   报文结构：[56 字节 SHA224 密码摘要（十六进制字符串）][CRLF][命令]...
 *   首部 56 字节与 SHA224(配置的 UUID) 完全一致才认定为 Trojan 连接。
 *
 * @param {Buffer} msg 首个报文
 * @returns {boolean}
 */
function isTrojanRequest(msg) {
  return Buffer.isBuffer(msg) && msg.length >= 58 && msg.slice(0, 56).toString() === TROJAN_PASSWORD_HASH;
}

/**
 * 解析 Trojan 握手报文头部。
 *   报文结构：[密码摘要 56B][CRLF 2B][命令 1B][目标类型 1B][目标地址][端口 2B][CRLF 2B][首包数据...]
 *
 * @param {Buffer} msg 首个报文
 * @returns {{host: string, port: number, payload: Buffer|null}|null} 解析失败返回 null
 */
function parseTrojanHeader(msg) {
  try {
    let offset = 56; // 跳过 56 字节的密码摘要
    if (msg.length < offset + 2) return null;
    if (msg[offset] === 0x0d && msg[offset + 1] === 0x0a) offset += 2; // 跳过 CRLF
    const cmd = msg.readUInt8(offset);
    if (cmd !== 0x01) return null; // 仅支持 TCP 代理命令（0x01），UDP(0x02) 不处理
    offset += 1;
    const atyp = msg.readUInt8(offset); // 目标地址类型：1=IPv4，3=域名，4=IPv6（Trojan 遵循 SOCKS5 编号）
    offset += 1;
    let host;
    if (atyp === 0x01) {
      host = msg.slice(offset, offset + 4).join('.'); // 4 字节 IPv4
      offset += 4;
    } else if (atyp === 0x03) {
      const hostLen = msg.readUInt8(offset);          // 1 字节域名长度
      host = msg.slice(offset + 1, offset + 1 + hostLen).toString();
      offset += 1 + hostLen;
    } else if (atyp === 0x04) {
      host = readIPv6(msg, offset);                   // 16 字节 IPv6
      offset += 16;
    } else {
      return null; // 未知地址类型
    }
    const port = msg.readUInt16BE(offset);
    offset += 2;
    if (msg[offset] === 0x0d && msg[offset + 1] === 0x0a) offset += 2; // 跳过第二个 CRLF
    // 其后为首包数据；可能不存在（客户端等待服务端先发言）
    return { host, port, payload: offset < msg.length ? msg.slice(offset) : null };
  } catch (err) {
    return null;
  }
}

/**
 * 处理 Trojan 连接：校验通过后直接中转流量（Trojan 无服务端响应帧）。
 *
 * @param {WebSocket} ws WebSocket 连接
 * @param {Buffer} msg 首个报文
 */
function handleTrojan(ws, msg) {
  const header = parseTrojanHeader(msg);
  if (!header || !header.host) {
    ws.close();
    return;
  }
  if (isBlockedDomain(header.host)) {
    ws.close(); // 目标命中测速域名黑名单，直接断开
    return;
  }
  forwardTraffic(ws, header.host, header.port, header.payload);
}

/* ============================== 十一、流量中转 ============================== */

/**
 * 将 WebSocket 流量中转到目标站点（VLESS / Trojan 共用此函数）。
 *
 * 实现要点：
 *   1. createWebSocketStream 把 WebSocket 包装成双工流，便于 pipe 到 TCP 套接字；
 *   2. 目标为域名时先解析出 IP 再连接：使用系统 DNS（/etc/resolv.conf），IPv6 优先，
 *      兼容 DNS64 / NAT64 的纯 IPv6 VPS；解析失败时直接用域名连接（由 Node 再走一次系统 DNS）；
 *   3. 握手报文中携带的首包数据（payload）需要在建立连接后立即写出；
 *   4. 所有 error 事件都静默处理，避免偶发异常导致进程崩溃。
 *
 * @param {WebSocket} ws WebSocket 连接
 * @param {string} host 目标主机（域名或 IP）
 * @param {number} port 目标端口
 * @param {Buffer|null} payload 握手报文中携带的首包数据（可能为空）
 */
function forwardTraffic(ws, host, port, payload) {
  const duplex = createWebSocketStream(ws);
  const connectTarget = (address) => {
    // 注意：net.connect 的连接成功回调不会传入任何参数，
    // 套接字对象需要通过回调内部的 this 获取（因此不能改成箭头函数）
    net.connect({ host: address, port }, function () {
      const socket = this;
      if (payload && payload.length > 0) socket.write(payload); // 先写出首包数据
      duplex.on('error', () => {}).pipe(socket).on('error', () => {}).pipe(duplex); // 双向转发
    }).on('error', () => {});
  };
  resolveHost(host)
    .then(connectTarget)             // 解析成功：按解析出的 IP 连接
    .catch(() => connectTarget(host)); // 解析失败：直接用域名连接
}

/* ============================== 十二、WebSocket 服务 ============================== */

/**
 * 按首个报文的特征自动识别协议并分发处理：
 *   VLESS  -> 首字节版本号 0 + 配置一致的 UUID；
 *   Trojan -> 首部 56 字节 SHA224 密码摘要匹配；
 *   两者都不匹配 -> 视为非法连接，直接关闭。
 *
 * @param {WebSocket} ws WebSocket 连接
 * @param {Buffer|string} msg 首个报文
 */
function routeFirstMessage(ws, msg) {
  if (isVlessRequest(msg)) return handleVless(ws, msg);
  if (isTrojanRequest(msg)) return handleTrojan(ws, msg);
  ws.close(); // 非法连接
}

/**
 * 创建 WebSocket 服务并挂载到 HTTP 服务上。
 * 仅接受路径以 /${WSPATH} 开头的升级请求（客户端可能附加 ?ed=xxxx 等查询参数）。
 *
 * @param {http.Server} httpServer HTTP 服务实例
 * @returns {WebSocket.Server} WebSocket 服务实例（用于挂载统一的错误处理）
 */
function attachWebSocketServer(httpServer) {
  const wss = new WebSocket.Server({ server: httpServer });
  wss.on('connection', (ws, req) => {
    const url = req.url || '';
    if (!url.startsWith(`/${CONFIG.WSPATH}`)) {
      ws.close(); // 路径不匹配，拒绝连接
      return;
    }
    // 只需监听首个报文完成协议识别与握手，
    // 后续数据由 createWebSocketStream 建立的管道自动双向转发
    ws.once('message', (msg) => routeFirstMessage(ws, msg)).on('error', () => {});
  });
  return wss;
}

/**
 * 监听失败（端口被占用 / 无权限等）时打印可读原因并以退出码 1 退出，而不是抛出未捕获异常。
 * 同时挂在 HTTP 服务与 WebSocket 服务上：ws 库会把底层服务的 error 事件再次转发到
 * WebSocket.Server 上，两边都不监听的话端口冲突只会留下一堆堆栈。使用标记保证只处理一次。
 *
 * @param {NodeJS.ErrnoException} err 监听错误
 */
let serverErrorHandled = false;
function handleServerError(err) {
  if (serverErrorHandled) return;
  serverErrorHandled = true;
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[错误] 端口 ${CONFIG.PORT} 已被占用，可能有另一个 node-ips 实例或其他程序正在使用该端口\n`);
  } else if (err.code === 'EACCES') {
    console.error(`\n[错误] 没有权限监听端口 ${CONFIG.PORT}（1024 以下的端口需要 root 权限，或改用其他端口）\n`);
  } else {
    console.error('\n[错误] 服务启动失败：', err, '\n');
  }
  process.exit(1);
}

/* ============================== 十三、启动入口 ============================== */

/**
 * 启动服务：按 TLS_ENABLE 决定创建 HTTPS 还是 HTTP 服务，挂载 WebSocket 服务并监听端口。
 */
function startServer() {
  const tlsOptions = CONFIG.TLS_ENABLE ? loadTlsOptions() : null; // 启用 HTTPS 时先加载并校验证书
  const protocol = tlsOptions ? 'https' : 'http';
  const httpServer = createHttpServer(tlsOptions);
  const wss = attachWebSocketServer(httpServer);
  httpServer.on('error', handleServerError);
  wss.on('error', handleServerError); // ws 会把底层服务的 error 转发到这里，必须同样监听
  httpServer.listen(CONFIG.PORT, () => {
    console.log('================================================');
    console.log('  node-ips 中间代理服务器已启动');
    console.log(`  配置来源 : ${CONFIG_SOURCE}`);
    console.log(`  监听端口 : ${CONFIG.PORT}`);
    console.log(`  服务协议 : ${protocol.toUpperCase()}${tlsOptions ? '（Cloudflare Origin 证书）' : ''}`);
    console.log(`  伪装网页 : ${protocol}://localhost:${CONFIG.PORT}/`);
    console.log(`  订阅地址 : ${protocol}://localhost:${CONFIG.PORT}/${CONFIG.SUB_PATH}`);
    console.log(`  WS 路径  : /${CONFIG.WSPATH}`);
    console.log('================================================');
  });
}

if (require.main === module) {
  startServer(); // 直接运行（node index.js / npm start / 守护脚本）时启动服务
} else {
  // 被 require 时不启动服务，导出内部函数便于单元测试与二次开发
  module.exports = { resolveHost, isCoveredBySan };
}
