<div align="center">

# node-ips

**IPS（Intermediate Proxy Server，中间代理服务器）**

基于 [eooce/node-ws](https://github.com/eooce/node-ws) 精简重写的轻量级代理服务端：
**仅保留 VLESS + Trojan 双协议**，无代理内核、单文件运行、开箱即用。

</div>

---

## 一、项目简介

node-ips 是一个部署在 Node.js 环境中的中间代理服务器。它把 HTTP 服务、伪装网页、
WebSocket 代理入口和订阅服务整合在一个进程里，非常适合部署到各类支持 Node.js 的
PaaS 平台或自己的 VPS 上。

**核心特性：**

- **双协议支持**：仅保留 VLESS 与 Trojan，移除 Shadowsocks，代码更精简；
- **无内核**：不依赖 Xray / Sing-box 等代理内核，协议握手与流量中转全部由
  纯 Node.js 实现（基于 `ws` 库）；
- **伪装页面**：浏览器直接访问域名时展示 `index.html` 普通网页，不暴露代理特征；
- **在线订阅**：访问 `https://域名/SUB_PATH` 获取 Base64 订阅，一次导入 2 个节点
  （VLESS 节点 + Trojan 节点）；
- **智能节点命名**：节点名格式为 `NAME-国家代码-协议`（全大写），例如
  `VPS-FR-VLESS`、`VPS-FR-TROJAN`，国家代码通过服务器 IP 自动获取；
- **.env 配置**：使用 Node.js >= 24 内置的 `process.loadEnvFile()` 读取 `.env`
  配置文件，无需第三方 dotenv 依赖；
- **双配置来源**：没有 `.env` 文件时自动使用平台后台注入的环境变量
  （适用于只能在网站后台添加环境变量的平台），两种方式可共存，
  平台注入的变量优先；
- **DoH 域名解析**：内置 Google / Cloudflare 的 DNS over HTTPS 解析，
  绕过平台受限或被污染的系统 DNS；
- **测速域名拦截**：自动拦截客户端对常见测速网站的请求，避免大流量测速
  导致托管平台封号或超额扣费。

## 二、项目结构

```
node-ips/
├── index.js        # 主程序：配置加载、HTTP 服务、协议处理、流量中转
├── index.html      # 伪装网页（与 node-ws 保持一致）
├── package.json    # 项目元信息与依赖（ws、axios）
├── .env.example    # 运行配置示例（复制为 .env 后使用）
└── README.md       # 本说明文件
```

## 三、环境要求

| 项目 | 要求 |
| ---- | ---- |
| Node.js | **>= 24.0.0**（使用内置 `process.loadEnvFile` 读取 `.env`；低于 21.7 的版本会自动走内置兜底解析，仍可运行，但推荐升级） |
| 依赖 | 仅 `ws`（WebSocket）与 `axios`（HTTP 请求），`npm install` 自动安装 |

生成一个可用的新 UUID（任选其一）：

```bash
node -e "console.log(require('crypto').randomUUID())"
cat /proc/sys/kernel/random/uuid
```

## 四、配置参数说明

所有参数均通过环境变量配置：本地部署写在 `.env` 文件中（复制 `.env.example`
得到），PaaS 平台部署则直接在网站后台添加同名环境变量。

| 变量名 | 是否必须 | 默认值 | 说明 |
| ------ | -------- | ------ | ---- |
| `UUID` | 否 | `5efabea4-f6d4-91fd-b8f0-17e004c89c60` | 用户 ID：VLESS 协议的 uuid，同时充当 Trojan 的连接密码。**强烈建议修改为自己的 UUID** |
| `PORT` | 否 | `3000` | HTTP / WebSocket 服务监听端口；平台若强制指定端口，请改为平台分配的端口 |
| `DOMAIN` | 否 | 空 | 节点域名（不带 `https://` 前缀）。填写后节点自动使用 TLS + 443 端口；**留空或填 `your-domain.com` 时自动获取服务器公网 IP 直连**（不启用 TLS，端口使用 `PORT`） |
| `SUB_PATH` | 否 | `sub` | 订阅路径，即订阅的访问令牌，建议设为不易被猜测的字符串 |
| `NAME` | 否 | 空 | 节点名称前缀；订阅节点名为 `NAME-国家代码-协议`，留空时省略前缀 |
| `WSPATH` | 否 | UUID 前 8 位 | WebSocket 连接路径，客户端连接节点时使用 |

**配置优先级：** 平台后台注入的环境变量 > 项目根目录 `.env` 文件 > 代码默认值。
（Node 内置的 `process.loadEnvFile()` 不会覆盖已存在的环境变量，因此两种配置
方式可安全共存。）

## 五、如何部署

### 方式一：本地 / VPS 部署

```bash
# 1. 解压项目并进入目录
unzip node-ips.zip && cd node-ips

# 2. 安装依赖
npm install

# 3. 生成配置文件并编辑（至少确认 UUID 与 DOMAIN）
cp .env.example .env
vi .env    # 或使用 nano 等其他编辑器

# 4. 启动
npm start

# 后台常驻（二选一）：
#   a) 使用 pm2
pm2 start index.js --name node-ips
#   b) 使用 systemd，新建 /etc/systemd/system/node-ips.service：
#      [Unit]
#      Description=node-ips proxy server
#      After=network.target
#      [Service]
#      WorkingDirectory=/opt/node-ips
#      ExecStart=/usr/bin/node index.js
#      Restart=always
#      [Install]
#      WantedBy=multi-user.target
#      然后执行：systemctl enable --now node-ips
```

启动成功后终端会打印配置来源、监听端口、订阅地址等信息，确认无误即可导入
客户端使用。

### 方式二：PaaS 平台部署（Hugging Face、Glitch 等）

1. 准备仓库或上传文件：需要 `index.js`、`index.html`、`package.json`
   （**README.md 与 .env 文件不要上传**）；
2. 在平台后台的 **Environment variables / Secrets** 中添加
   `UUID`、`PORT`、`DOMAIN`、`SUB_PATH`、`NAME`、`WSPATH` 等变量
   （只添加需要覆盖默认值的即可）；
3. 平台启动项目（`npm start`）后，用平台分配的域名访问
   `https://域名/SUB_PATH` 获取订阅。

> 说明：这类平台通常无法上传 `.env` 文件，node-ips 检测不到本地 `.env`
> 时会自动使用平台注入的环境变量，无需任何额外设置。

## 六、订阅与节点使用

### 获取订阅

浏览器或客户端访问（非标端口时请在域名后追加端口）：

```
https://你的域名/SUB_PATH
```

返回内容为 Base64 编码的订阅文本，解码后包含 **2 个节点链接**：

| 节点 | 链接形式 | 名称示例 |
| ---- | -------- | -------- |
| 节点 1 | `vless://UUID@地址:端口?...#名称` | `VPS-FR-VLESS` |
| 节点 2 | `trojan://UUID@地址:端口?...#名称` | `VPS-FR-TROJAN` |

节点名格式为 `NAME-国家代码-协议`（全大写），其中国家代码在首次请求订阅时
通过服务器 IP 自动查询（首选 `api.ip.sb`，备用 `ip-api.com`）。

### 导入客户端

- **直接订阅**：在 v2rayN、v2rayNG、NekoBox、Shadowrocket、Clash Verge 等客户端
  中添加订阅地址 `https://你的域名/SUB_PATH`，更新即可；
- **手动导入**：把订阅返回的 Base64 内容解码后逐条复制链接，使用客户端的
  “从剪贴板导入”功能。

### 工作路径一览

| 路径 | 用途 |
| ---- | ---- |
| `https://域名/` | 浏览器访问，返回 index.html 伪装网页 |
| `https://域名/WSPATH` | 客户端 WebSocket 代理入口（VLESS / Trojan 自动识别） |
| `https://域名/SUB_PATH` | 获取 Base64 订阅（2 个节点） |

## 七、与 node-ws 的主要差异

| 差异点 | node-ws | node-ips |
| ------ | ------- | -------- |
| 协议 | VLESS + Trojan + Shadowsocks | 仅 VLESS + Trojan |
| 哪吒探针 | 支持（NEZHA_SERVER / NEZHA_PORT / NEZHA_KEY） | 已移除 |
| 自动保活 | 支持（AUTO_ACCESS） | 已移除 |
| 配置方式 | 仅环境变量 | `.env` 文件 + 环境变量双支持（Node >= 24 内置 loadEnvFile） |
| Node 版本 | >= 14 | >= 24 |
| 节点命名 | `NAME-国家代码-ISP` | `NAME-国家代码-协议`（如 `VPS-FR-VLESS`） |
| 代码组织 | 单段式长函数 | 按职责拆分函数，含详细中文注释 |
| 其他 | - | 修复公网 IP 获取失败时的兜底域名拼写；订阅路径支持查询参数 |

## 八、注意事项与免责声明

1. 本项目仅供学习与研究网络协议技术使用，请遵守所在地区的法律法规，
   不得用于任何非法用途；
2. 使用免费 PaaS 平台时请控制流量与并发，避免账号被封禁；
3. `README.md` 为说明文件，部署时请不要上传到平台；
4. `DOMAIN` 建议填写已反代或套了 CDN 的域名，直连 IP 模式不启用 TLS，
   安全性与抗封锁能力较弱。

## 九、开源协议说明（基于 GPL）

本项目基于 `eooce/node-ws`（GPL-3.0）精简重写，同样遵循 **GNU 通用公共许可证
（GPL-3.0）** 发布：

1. 你可以自由地使用、复制、修改和分发本项目，前提是保留原作者信息及本协议内容；
2. 修改后的版本也必须以相同协议开源；
3. 未经原项目原作者明确授权，不得将本项目或其任何部分用于商业用途。

原项目地址：https://github.com/eooce/node-ws
