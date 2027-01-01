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
 *    4. 函数按职责拆分，并补充详细的中文注释，方便学习与二次开发。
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
const fs = require('fs');       // 读取 index.html 伪装页面与低版本 Node 的 .env 兜底解析
const path = require('path');   // 拼接文件绝对路径
const crypto = require('crypto'); // 计算 Trojan 密码的 SHA224 摘要
const net = require('net');     // 建立到目标站点的 TCP 连接（流量中转）
const axios = require('axios'); // 请求国家代码接口 / 公网 IP 接口 / DoH 解析接口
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
 *   UUID     - 用户 ID，VLESS 的 uuid，同时充当 Trojan 的连接密码
 *   PORT     - HTTP / WebSocket 监听端口
 *   DOMAIN   - 节点域名（留空或为占位域名时，自动获取公网 IP 直连）
 *   SUB_PATH - 订阅路径（访问 http://域名/SUB_PATH 获取订阅）
 *   NAME     - 节点名称前缀（订阅节点名格式：NAME-国家代码-协议）
 *   WSPATH   - WebSocket 连接路径（留空时默认取 UUID 前 8 位）
 */
function readConfig() {
  const UUID = process.env.UUID || '5efabea4-f6d4-91fd-b8f0-17e004c89c60'; // 用户 ID（VLESS uuid / Trojan 密码）
  return Object.freeze({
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

// 获取公网 IP 失败时的兜底节点地址（提醒使用者去配置 DOMAIN）
const FALLBACK_ADDRESS = 'change-your-domain.com';

// 测速网站域名黑名单：拦截客户端对测速网站的请求，
// 避免大流量测速把托管平台（PaaS）的节点打爆或触发封号
const BLOCKED_DOMAINS = [
  'speedtest.net', 'fast.com', 'speedtest.cn', 'speed.cloudflare.com', 'speedof.me',
  'testmy.net', 'bandwidth.place', 'speed.io', 'librespeed.org', 'speedcheck.org',
];

// DNS over HTTPS（DoH）解析服务列表：按顺序尝试，
// 用于部分平台禁用系统 DNS 或污染严重的环境，解析失败则退回系统 DNS 直连
const DNS_OVER_HTTPS_SERVERS = [
  { name: 'Google',     url: 'https://dns.google/resolve' },
  { name: 'Cloudflare', url: 'https://cloudflare-dns.com/dns-query' },
];

/**
 * 节点对外信息（首个订阅请求到达时确定并缓存）：
 *   country - 服务器所处国家的两位国家代码（如 FR、US）
 *   address - 对外的节点地址（域名或公网 IP）
 *   port    - 对外的节点端口
 *   tls     - 是否启用 TLS（'tls' | 'none'）
 */
const nodeInfo = { country: '', address: '', port: 443, tls: 'tls' };

/* ============================== 四、通用工具函数 ============================== */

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
 * 通过 DNS over HTTPS 解析域名（绕过平台受限或被污染的系统 DNS）。
 * 所有 DoH 服务均失败时抛出异常，由调用方退回系统 DNS 直连。
 *
 * @param {string} host 待解析的域名
 * @returns {Promise<string>} 解析出的 IPv4 地址
 */
async function resolveHost(host) {
  // IPv4 字面量无需解析，直接返回
  if (isIPv4(host)) return host;

  for (const server of DNS_OVER_HTTPS_SERVERS) {
    try {
      const res = await axios.get(server.url, {
        timeout: 5000,
        headers: { Accept: 'application/dns-json' },
        params: { name: host, type: 'A' },
      });
      const answer = res.data && Array.isArray(res.data.Answer) ? res.data.Answer : [];
      const record = answer.find((item) => item.type === 1); // type=1 即 A 记录（IPv4）
      if (record && record.data) return record.data;
    } catch (err) {
      // 当前 DoH 服务失败，继续尝试下一个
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
 *   1. 已配置有效 DOMAIN      -> 使用域名 + TLS + 443 端口（推荐，可套 CDN）；
 *   2. 未配置 DOMAIN          -> 自动获取公网 IP 直连，不启用 TLS，端口为监听端口；
 *   3. 获取公网 IP 失败       -> 使用兜底域名，提醒使用者配置 DOMAIN。
 *
 * @returns {Promise<{address: string, port: number, tls: string}>}
 */
async function resolveNodeAddress() {
  // 情况 1：配置了有效域名（非空且非占位值）
  if (CONFIG.DOMAIN && CONFIG.DOMAIN !== DOMAIN_PLACEHOLDER) {
    return { address: CONFIG.DOMAIN, port: 443, tls: 'tls' };
  }
  // 情况 2：未配置域名，尝试自动获取公网 IPv4 直连
  try {
    const res = await axios.get('https://api-ipv4.ip.sb/ip', { timeout: 5000 });
    const ip = String(res.data).trim();
    if (ip && isIPv4(ip)) {
      return { address: ip, port: CONFIG.PORT, tls: 'none' };
    }
  } catch (err) {
    // 获取公网 IP 失败，走兜底
  }
  // 情况 3：兜底占位域名
  return { address: FALLBACK_ADDRESS, port: 443, tls: 'tls' };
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
  const { address, port, tls } = nodeInfo;
  const extraParams = protocol === 'vless' ? 'encryption=none' : ''; // VLESS 需要固定 encryption=none
  const query = [
    extraParams,
    `security=${tls}`,        // TLS 模式：配置了域名则为 tls，IP 直连则为 none
    `sni=${address}`,         // TLS SNI，填节点地址
    'fp=chrome',              // TLS 指纹伪装为 Chrome
    'type=ws',                // 传输层：WebSocket
    `host=${address}`,        // WS 请求 Host 头
    `path=%2F${CONFIG.WSPATH}`, // WS 路径（%2F 即 "/"）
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

/* ============================== 七、HTTP 服务 ============================== */

/**
 * 创建 HTTP 服务并分发路由：
 *   GET /                 -> 返回 index.html 伪装网页
 *   GET /${SUB_PATH}      -> 返回 Base64 订阅内容（2 个节点）
 *   其他                  -> 404
 *
 * @returns {http.Server} HTTP 服务实例（WebSocket 服务会挂载在其上）
 */
function createHttpServer() {
  return http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0]; // 去掉查询参数后再匹配路径
    if (pathname === '/') {
      serveHomePage(res);
    } else if (pathname === `/${CONFIG.SUB_PATH}`) {
      serveSubscription(res);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found\n');
    }
  });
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

/* ============================== 八、VLESS 协议处理 ============================== */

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

/* ============================== 九、Trojan 协议处理 ============================== */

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

/* ============================== 十、流量中转 ============================== */

/**
 * 将 WebSocket 流量中转到目标站点（VLESS / Trojan 共用此函数）。
 *
 * 实现要点：
 *   1. createWebSocketStream 把 WebSocket 包装成双工流，便于 pipe 到 TCP 套接字；
 *   2. 优先通过 DoH 解析域名后再连接（部分平台系统 DNS 不可用），
 *      DoH 失败时退回系统 DNS，直接用域名连接；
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
    .then(connectTarget)          // DoH 解析成功：按解析出的 IP 连接
    .catch(() => connectTarget(host)); // DoH 失败：退回系统 DNS 直接连域名
}

/* ============================== 十一、WebSocket 服务 ============================== */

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
}

/* ============================== 十二、启动入口 ============================== */

/**
 * 启动服务：创建 HTTP 服务、挂载 WebSocket 服务并监听端口。
 */
function startServer() {
  const httpServer = createHttpServer();
  attachWebSocketServer(httpServer);
  httpServer.listen(CONFIG.PORT, () => {
    console.log('================================================');
    console.log('  node-ips 中间代理服务器已启动');
    console.log(`  配置来源 : ${CONFIG_SOURCE}`);
    console.log(`  监听端口 : ${CONFIG.PORT}`);
    console.log(`  伪装网页 : http://localhost:${CONFIG.PORT}/`);
    console.log(`  订阅地址 : http://localhost:${CONFIG.PORT}/${CONFIG.SUB_PATH}`);
    console.log(`  WS 路径  : /${CONFIG.WSPATH}`);
    console.log('================================================');
  });
}

startServer();
