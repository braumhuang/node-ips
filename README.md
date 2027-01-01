<div align="center">

# node-ips

**IPS（Intermediate Proxy Server，中间代理服务器）**

基于 [eooce/node-ws](https://github.com/eooce/node-ws) 精简重写的轻量级代理服务端：
**仅保留 VLESS + Trojan 双协议**，无代理内核、单文件运行、开箱即用。

</div>

---

## 一、项目简介

node-ips 是一个部署在 Node.js 环境中的中间代理服务器。它把 HTTP(S) 服务、伪装网页、
WebSocket 代理入口和订阅服务整合在一个进程里，非常适合部署到各类支持 Node.js 的
PaaS 平台或自己的 VPS 上。

**核心特性：**

- **双协议支持**：仅保留 VLESS 与 Trojan，移除 Shadowsocks，代码更精简；
- **无内核**：不依赖 Xray / Sing-box 等代理内核，协议握手与流量中转全部由
  纯 Node.js 实现（基于 `ws` 库）；
- **HTTPS 支持**：通过 `TLS_ENABLE / TLS_KEY_PATH / TLS_CRT_PATH` 三个参数即可启用
  HTTPS，可直接加载 Cloudflare Origin CA 签发的免费证书，配合 Cloudflare 代理使用
  （见「HTTPS（Cloudflare 免费证书）」）；
- **守护与开机自启**：自带 `startup.sh`，一条命令实现后台守护（崩溃自动重启、默认每小时
  健康检查卡死进程）、开机 / 重启后延迟若干秒自动启动，支持 `status` / `close` / `restore`
  管理命令（见「守护与开机自启」）；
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
- **域名解析**：优先使用系统 DNS（即 `/etc/resolv.conf`），IPv6 优先、没有再退回 IPv4，
  纯 IPv6 + DNS64 / NAT64 的 VPS 不用任何额外设置就能访问 IPv4-only 站点；只有在系统 DNS
  不可用时（如平台禁用了系统 DNS）才回落到 Google / Cloudflare 的 DoH；
- **测速域名拦截**：自动拦截客户端对常见测速网站的请求，避免大流量测速
  导致托管平台封号或超额扣费。

## 二、项目结构

```
node-ips/
├── index.js        # 主程序：配置加载、HTTP/HTTPS 服务、协议处理、流量中转
├── index.html      # 伪装网页（与 node-ws 保持一致）
├── startup.sh      # 守护 + 开机自启脚本（VPS 部署用）
├── package.json    # 项目元信息与依赖（ws、axios）
├── .env.example    # 运行配置示例（复制为 .env 后使用）
├── run/            # startup.sh 的运行时文件（日志、pid），运行后自动生成
└── README.md       # 本说明文件
```

## 三、环境要求

| 项目 | 要求 |
| ---- | ---- |
| Node.js | **>= 24.0.0**（使用内置 `process.loadEnvFile` 读取 `.env`；低于 21.7 的版本会自动走内置兜底解析，仍可运行，但推荐升级） |
| 依赖 | 仅 `ws`（WebSocket）与 `axios`（HTTP 请求），`npm install` 自动安装 |
| HTTPS | PEM 格式的证书与私钥文件（Cloudflare Origin CA 免费证书即可），监听 1024 以下端口（如 443）需要 root 权限，`8443` 等端口不需要 |
| 开机自启 | 系统装有 `cron` / `crontab`（Debian、Ubuntu、CentOS 等常规 VPS 镜像默认都有），脚本为 bash |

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
| `TLS_ENABLE` | 否 | `false` | 是否启用 HTTPS。`true` 时 node-ips 直接用下面的证书 / 私钥提供 HTTPS 服务（用于 Cloudflare Origin CA 免费证书），`false` 为纯 HTTP |
| `TLS_KEY_PATH` | 启用 HTTPS 时必须 | 空 | TLS 私钥文件路径（PEM 格式，Cloudflare 创建证书时得到的 Private Key），例如 `/etc/ssl/cloudflare/neoheberg.key` |
| `TLS_CRT_PATH` | 启用 HTTPS 时必须 | 空 | TLS 证书文件路径（PEM 格式，Cloudflare 创建证书时得到的 Origin Certificate），例如 `/etc/ssl/cloudflare/neoheberg.crt` |
| `UUID` | 否 | `5efabea4-f6d4-91fd-b8f0-17e004c89c60` | 用户 ID：VLESS 协议的 uuid，同时充当 Trojan 的连接密码。**强烈建议修改为自己的 UUID** |
| `PORT` | 否 | `3000` | HTTP(S) / WebSocket 服务监听端口；平台若强制指定端口，请改为平台分配的端口。**启用 HTTPS 后监听的就是这个端口，不是固定 443**，按需填 `8443` 等均可；若域名经 Cloudflare 代理，需取 Cloudflare 支持的 HTTPS 端口之一：`443 / 2053 / 2083 / 2087 / 2096 / 8443`（Cloudflare 回源端口与客户端访问端口一致） |
| `DOMAIN` | 否 | 空 | 节点域名（不带 `https://` 前缀）。填写后节点自动使用 TLS（端口见「TLS 启用时订阅的变化」）；**留空或填 `your-domain.com` 时自动获取服务器公网 IP 直连**（不启用 TLS，端口使用 `PORT`；若 `TLS_ENABLE=true` 则下发 IP + `PORT` + TLS，并附带 `allowInsecure=1`） |
| `SUB_PATH` | 否 | `sub` | 订阅路径，即订阅的访问令牌，建议设为不易被猜测的字符串 |
| `NAME` | 否 | 空 | 节点名称前缀；订阅节点名为 `NAME-国家代码-协议`，留空时省略前缀 |
| `WSPATH` | 否 | UUID 前 8 位 | WebSocket 连接路径，客户端连接节点时使用 |

**配置优先级：** 平台后台注入的环境变量 > 项目根目录 `.env` 文件 > 代码默认值。
（Node 内置的 `process.loadEnvFile()` 不会覆盖已存在的环境变量，因此两种配置
方式可安全共存。）

**HTTPS 证书校验：** `TLS_ENABLE=true` 时，node-ips 启动前会读取并校验证书：文件可读、
私钥与证书匹配、私钥未加密，并打印证书主体 / 签发者 / 覆盖域名 / 有效期。任何一项
不满足都会打印原因并以退出码 1 退出（**不会**静默回落到 HTTP），按提示修正即可。

## 五、如何部署

### 方式一：本地 / VPS 部署

```bash
# 1. 解压项目并进入目录
unzip node-ips.zip && cd node-ips

# 2. 安装依赖
npm install

# 3. 生成配置文件并编辑（至少确认 UUID 与 DOMAIN；启用 HTTPS 时再配置 TLS_* 三项）
cp .env.example .env
vi .env    # 或使用 nano 等其他编辑器

# 4. 启动
npm start             # 前台运行，调试用（Ctrl+C 停止）
sudo ./startup.sh     # VPS 推荐：后台守护 + 开机自启，详见「守护与开机自启（startup.sh）」

# 其他后台方案（不想用 startup.sh 时）：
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

启动成功后终端（或 `run/node-ips.log`）会打印配置来源、监听端口、服务协议、
订阅地址等信息，确认无误即可导入客户端使用。

> **纯 IPv6 VPS（NAT64 / DNS64）**：node-ips 转发流量时用**系统解析器**（`/etc/resolv.conf`）
> 解析目标域名，IPv6 优先、没有 IPv6 再退回 IPv4。DNS64 合成的 AAAA 记录只有系统解析器
> 才拿得到（DoH 只返回真实记录、不做合成），所以只要 VPS 本身配好了 DNS64（例如 nat64.net），
> node-ips 不需要任何额外设置就能访问 IPv4-only 的站点。在 VPS 上执行
> `dig AAAA 某个只有 IPv4 的域名`，能看到以 NAT64 前缀开头的合成地址就说明生效了。

### 方式二：PaaS 平台部署（Hugging Face、Glitch 等）

1. 准备仓库或上传文件：需要 `index.js`、`index.html`、`package.json`
   （**README.md 与 .env 文件不要上传**）；
2. 在平台后台的 **Environment variables / Secrets** 中添加
   `UUID`、`PORT`、`DOMAIN`、`SUB_PATH`、`NAME`、`WSPATH` 等变量
   （只添加需要覆盖默认值的即可）；
3. 平台启动项目（`npm start`）后，用平台分配的域名访问
   `https://域名/SUB_PATH` 获取订阅。

> 说明：这类平台通常无法上传 `.env` 文件，node-ips 检测不到本地 `.env`
> 时会自动使用平台注入的环境变量，无需任何额外设置。PaaS 平台的 HTTPS 由平台
> 自己终止，**不要**在这些平台上配置 `TLS_*` 参数；若平台禁用了系统 DNS，
> node-ips 会自动回落到 Google / Cloudflare 的 DoH 解析目标域名。

## 六、HTTPS（Cloudflare 免费证书）

### 1. 工作原理

Cloudflare **Origin CA** 是 Cloudflare 提供的免费证书签发服务，专门用于
Cloudflare 与你的源站（VPS）之间加密：

```
客户端 ──HTTPS──▶ Cloudflare 边缘节点 ──HTTPS（Origin 证书）──▶ VPS 上的 node-ips（TLS_ENABLE=true）
```

要点：

- Origin 证书**只被 Cloudflare 信任**，浏览器 / 客户端直连 VPS 会提示证书不受信，
  这是正常的，它本来就不是给客户端直接校验用的。因此域名必须托管在 Cloudflare
  并开启代理（DNS 记录为橙色云朵），SSL/TLS 模式设为 **Full (strict)**；
- 它只加密 Cloudflare → 源站这一段，客户端到 Cloudflare 这一段由 Cloudflare 的
  边缘证书负责（Cloudflare 官方说明）；
- 启用 HTTPS 后 node-ips 监听的就是 `PORT`（可以是任意端口，如 `8443`），不是只能用 443；
  但 Cloudflare 只在固定端口上代理 HTTPS：`443 / 2053 / 2083 / 2087 / 2096 / 8443`，
  且回源端口与客户端访问端口一致，所以域名经 Cloudflare 代理时 `PORT` 要取其中之一
  （其他端口需在 Cloudflare 用 Origin Rules 改写回源端口，见第 8 节）；
- 证书不能把 IP 地址写进 SAN，域名要填在 `DOMAIN` 里。

### 2. 第 1 步：在 Cloudflare 创建 Origin 证书

1. 登录 Cloudflare 控制台，选择你的域名，进入 **SSL/TLS → Origin Server（源服务器）**，
   在 **Origin Certificates** 选项卡点击 **Create Certificate**；
2. 保持默认的 **Generate private key and CSR with Cloudflare**，私钥类型选
   **RSA (2048)** 或 **ECC (prime256v1)**（node-ips 两者都支持）；
3. 主机名默认已包含 `*.你的域名.com` 与 `你的域名.com`（一级通配符 + 根域），
   如需更深层级子域名可自行追加；
4. 选择有效期，点击 **Create**，密钥格式选 **PEM**（OpenSSL 服务器通用的 Base64 格式）；
5. 页面会显示 **Origin Certificate** 与 **Private Key** 两段内容，分别复制保存为
   本地文件，例如 `neoheberg.crt`（证书）与 `neoheberg.key`（私钥）。
   **私钥离开页面后无法再次查看**，务必先保存。

> 下文以 `neoheberg.crt` / `neoheberg.key` 为例，请替换成你自己的文件名。

### 3. 第 2 步：通过 SSH 上传证书到 /etc/ssl/cloudflare/

以 **root 登录 VPS** 的情形（最常见的 VPS 镜像）：

```bash
# 以下命令在你本地电脑的终端执行（把 1.2.3.4 换成 VPS 的 IP，路径换成证书所在目录）
# 先在 VPS 上创建目录
ssh root@1.2.3.4 'mkdir -p /etc/ssl/cloudflare && chmod 700 /etc/ssl/cloudflare'

# 上传证书与私钥
scp /path/to/neoheberg.crt /path/to/neoheberg.key root@1.2.3.4:/etc/ssl/cloudflare/
```

如果 VPS **禁止 root 直接 SSH 登录**（例如以 `ubuntu` 用户登录），先传到临时目录再移动：

```bash
scp /path/to/neoheberg.crt /path/to/neoheberg.key ubuntu@1.2.3.4:/tmp/
ssh ubuntu@1.2.3.4
sudo mkdir -p /etc/ssl/cloudflare && sudo chmod 700 /etc/ssl/cloudflare
sudo mv /tmp/neoheberg.crt /tmp/neoheberg.key /etc/ssl/cloudflare/
rm -f /tmp/neoheberg.*          # 删除临时目录里的副本
exit
```

Windows 用户可在 **PowerShell / Git Bash** 中直接使用同样的 `ssh` / `scp` 命令，
或者用 WinSCP 等 SFTP 客户端把两个文件拖到 `/etc/ssl/cloudflare/`（需用 root 账号连接）。

### 4. 第 3 步：设置属主与权限（chown / chmod）

SSH 登录 VPS 后执行（目录仅 root 可进入，私钥仅 root 可读，证书是公开信息可读）：

```bash
sudo chown root:root /etc/ssl/cloudflare/neoheberg.crt /etc/ssl/cloudflare/neoheberg.key
sudo chmod 700 /etc/ssl/cloudflare            # 目录：仅 root 可进入
sudo chmod 600 /etc/ssl/cloudflare/neoheberg.key   # 私钥：仅 root 可读写（切勿 644/777）
sudo chmod 644 /etc/ssl/cloudflare/neoheberg.crt   # 证书：公开信息，可读

ls -l /etc/ssl/cloudflare/
```

预期结果：

```
-rw-r--r-- 1 root root 1903 ... neoheberg.crt
-rw------- 1 root root 1704 ... neoheberg.key
```

> node-ips 需要能读到私钥，因此**建议用 root（或 `sudo`）运行 node-ips / startup.sh**。
> 若必须以普通用户运行（设为 `alice`），把目录与私钥的属主改为该用户即可（权限仍保持严格）：
> `sudo chown alice:alice /etc/ssl/cloudflare /etc/ssl/cloudflare/neoheberg.key`，
> 否则启动会报 `无法读取私钥文件 ... EACCES`。

### 5. 第 4 步：验证证书

以下命令都在 **VPS 上**执行（先 `cd /etc/ssl/cloudflare`，或使用绝对路径）：

```bash
# 1) 查看证书信息：签发者应带有 Cloudflare Origin CA 字样，覆盖域名应包含你的域名，注意有效期
openssl x509 -in neoheberg.crt -noout -issuer -dates -ext subjectAltName
# 示例输出：
# issuer=C=US, O=CloudFlare, Inc., CN=Cloudflare Origin SSL Certificate Authority   （ECC 证书为 CloudFlare Origin SSL ECC Certificate Authority）
# notBefore=... GMT
# notAfter=... GMT
# X509v3 Subject Alternative Name:
#     DNS:你的域名.com, DNS:*.你的域名.com

# 2) 确认私钥与证书是同一张证书：两条命令输出的 MD5 必须一致（RSA / ECC 都适用）
openssl x509 -in neoheberg.crt -noout -pubkey | openssl md5
openssl pkey -in neoheberg.key -pubout | openssl md5

# 3) 查看私钥类型；若提示 Enter pass phrase，说明私钥带密码，node-ips 不支持，需先去掉密码
openssl pkey -in neoheberg.key -noout -text | head -1
# 示例输出：Private-Key: (2048 bit)  或  Private-Key: (256 bit)

# 4) 确认权限正确（见上一步）
ls -l /etc/ssl/cloudflare/
```

证书去掉密码（仅当第 3 步提示输入口令时需要）：

```bash
sudo openssl pkey -in neoheberg.key -out neoheberg.new.key && sudo mv neoheberg.new.key neoheberg.key
sudo chmod 600 neoheberg.key && sudo chown root:root neoheberg.key
```

启动 node-ips 后再做两项运行时验证（示例按 `PORT=443` 写，换成你的实际端口，如 `8443`）：

```bash
# 5) 查看 node-ips 实际对外提供的证书：签发者应为 Cloudflare Origin CA
openssl s_client -connect 127.0.0.1:443 -servername 你的域名.com </dev/null 2>/dev/null | openssl x509 -noout -issuer -subject -dates

# 6) 直接请求源站：加 -k 忽略校验应返回 200；不加 -k 会报证书校验失败 —— 这是预期的，
#    因为 Origin 证书只被 Cloudflare 信任
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1:443/
```

node-ips 启动时也会把证书主体、签发者、覆盖域名、有效期打印到终端 / `run/node-ips.log`，
并在证书过期、即将过期（不足 30 天）或覆盖域名不包含 `DOMAIN` 时给出 `[TLS] 警告`。

### 6. 第 5 步：修改 node-ips 配置并启动

`.env` 中（或平台后台环境变量）：

```ini
TLS_ENABLE=true
TLS_KEY_PATH=/etc/ssl/cloudflare/neoheberg.key
TLS_CRT_PATH=/etc/ssl/cloudflare/neoheberg.crt

UUID=你的-uuid
PORT=443                   # HTTPS 监听的就是这个端口，也可以是 8443 等；经 Cloudflare 代理需用其支持的 HTTPS 端口
DOMAIN=你的域名.com        # 接入 Cloudflare 的域名（不能是占位值 your-domain.com）
SUB_PATH=一个不易猜到的字符串
NAME=VPS
```

然后在项目目录用 root 启动：

```bash
sudo ./startup.sh          # 启动 + 守护 + 开机自启；也可先 npm start 前台调试
```

### 7. 第 6 步：Cloudflare 侧设置与端到端验证

1. **DNS**：为 `你的域名.com` 添加 `A` 记录指向 VPS 的 IPv4（纯 IPv6 的 VPS 添加
   `AAAA` 记录即可，Cloudflare 会同时接收 IPv4 / IPv6 访问），代理状态开启
   （**Proxied，橙色云朵**）；
2. **SSL/TLS → Overview**：加密模式选择 **Full (strict)**；
3. 在 VPS 的安全组 / 防火墙（如 ufw）放行 `PORT`（如 443 或 8443）；
4. 端到端验证（任意一台能上网的电脑上执行）：

```bash
curl -v https://你的域名.com/ -o /dev/null 2>&1 | grep -E 'issuer:|subject:|HTTP/'
# 预期：issuer 是公共 CA（Cloudflare 边缘证书），HTTP/1.1 200 OK
```

浏览器打开 `https://你的域名.com/` 能看到伪装网页，客户端更新订阅即可使用。

### 8. TLS 启用时订阅的变化

| 配置 | 订阅下发的节点 | 说明 |
| ---- | -------------- | ---- |
| `DOMAIN` 已配置 | `域名:PORT` + `security=tls` | 推荐做法（走 Cloudflare 代理）。`PORT` 是 Cloudflare 支持的 HTTPS 端口（443/2053/2083/2087/2096/8443）时下发实际端口；其他端口（如 3000）Cloudflare 无法直接回源，需在 Cloudflare 用 **Origin Rules** 把回源端口改写成 `PORT`，此时订阅下发 443 |
| `DOMAIN` 留空，`TLS_ENABLE=true` | `公网IP:PORT` + `security=tls` + `allowInsecure=1` | 直连 IP 的证书不被客户端信任，只能跳过校验（仅供临时测试，请配置 `DOMAIN`） |
| `DOMAIN` 留空，`TLS_ENABLE=false` | `公网IP:PORT` + `security=none` | 原有行为（纯 HTTP） |

### 9. 常见问题

| 现象 | 原因与处理 |
| ---- | -------- |
| 启动报 `无法读取私钥文件 ... EACCES` | 私钥权限 / 属主不对，或没用 root 运行。按第 3 步 `chmod 600` + `chown root`，并用 `sudo ./startup.sh` 启动 |
| 启动报 `私钥 ... 与证书 ... 不匹配` | 两个文件不是同一张证书（复制时少了 `-----BEGIN/END-----` 行，或文件错位）。按第 4 步第 2 条命令比对 MD5 |
| 启动报 `不支持带密码的私钥` | 私钥带口令，按第 4 步「去掉密码」处理 |
| Cloudflare 返回 **526 Invalid SSL certificate** | Full (strict) 模式下源站证书校验失败：证书不包含该域名（SAN）、已过期、或私钥不匹配。按第 4 步逐项检查 |
| Cloudflare 返回 **525 SSL handshake failed** | Cloudflare 以 HTTPS 回源，但 `PORT` 上是明文 HTTP：确认 `TLS_ENABLE=true` 且已重启（`sudo ./startup.sh restart`） |
| Cloudflare 返回 **521 / 523** | Cloudflare 连不上源站：node-ips 未运行、`PORT` 不是 Cloudflare 支持的 HTTPS 端口（443 / 2053 / 2083 / 2087 / 2096 / 8443），或防火墙未放行 |
| 浏览器直接访问 `https://VPS的IP` 报证书错误 | 正常现象，Origin 证书只被 Cloudflare 信任；请通过接入 Cloudflare 的域名访问 |
| 更换证书后如何生效 | 替换 `/etc/ssl/cloudflare/` 下的文件后执行 `sudo ./startup.sh restart` |

## 七、守护与开机自启（startup.sh）

### 1. 快速使用

```bash
cd node-ips
chmod +x startup.sh

sudo ./startup.sh            # 启动 node-ips 并守护（崩溃自动重启），同时设置开机自启
sudo ./startup.sh status      # 查看当前状态
sudo ./startup.sh close       # 关闭 node-ips
sudo ./startup.sh restore     # 关闭 node-ips，并撤销守护与开机自启
```

### 2. 命令说明

| 命令 | 作用 |
| ---- | ---- |
| `./startup.sh`（或 `start`） | 启动 node-ips，后台守护进程负责在 node-ips 退出后自动重启；同时在 crontab 写入 `@reboot` 行，VPS 开机 / 重启后延迟 `BOOT_DELAY` 秒（默认 2 秒）自动执行同样的启动。重复执行是幂等的，不会产生多个实例 |
| `./startup.sh status` | 查看当前状态：守护进程 / node-ips 是否运行（PID、已运行时间、累计重启次数）、监听地址、HTTPS 是否启用、开机自启是否已设置，以及最近 10 行日志。运行中返回 0，未运行返回 1 |
| `./startup.sh close` | **关闭 node-ips**：停止 node-ips 进程与守护进程，释放端口。**开机自启保留**，VPS 下次重启会再次自动启动 |
| `./startup.sh restore` | 关闭 node-ips，并**撤销守护与开机自启**（删除 crontab 中本脚本写入的 `@reboot` 行，其他 cron 任务不受影响），恢复到未安装状态。日志保留在 `run/node-ips.log`，可手动删除 `run/` 目录 |
| `./startup.sh restart` | 重启 node-ips（修改 `.env`、更换证书后使用） |

### 3. 可修改配置

直接编辑 `startup.sh` 顶部的变量，或用环境变量覆盖（例如 `BOOT_DELAY=5 sudo -E ./startup.sh`）：

| 变量 | 默认值 | 说明 |
| ---- | ------ | ---- |
| `BOOT_DELAY` | `2` | 开机 / 重启后延迟多少秒启动 node-ips（在 crontab 的 `@reboot` 行触发的 `boot` 动作中生效；修改后下次开机生效，无需重新安装） |
| `RESTART_DELAY` | `3` | node-ips 退出后间隔多少秒重启；连续快速退出（通常为配置错误）时间隔自动翻倍，避免刷屏 |
| `MAX_RESTART_DELAY` | `300` | 重启间隔的上限（秒） |
| `HEALTH_CHECK_INTERVAL` | `3600` | 每隔多少秒对 node-ips 做一次健康检查（默认 1 小时）。守护进程向本机 node-ips 发一个 HTTP(S) 请求，连续 2 次无响应说明进程还在但已卡死，会自动停止并重启；`0` 为关闭 |
| `START_TIMEOUT` | `15` | 启动后最多等待多少秒确认 node-ips 就绪 |
| `NODE_BIN` | 空 | node 可执行文件路径；留空自动检测（会记住检测结果，nvm / `/usr/local/bin` 安装也能在 cron 的精简 PATH 下找到） |
| `LOG_MAX_BYTES` | `1048576` | 日志超过该大小（1 MB）时轮转为 `node-ips.log.1` |

### 4. 原理与运行时文件

- **守护**：`startup.sh` 在后台起一个循环（`startup.sh supervise`，独立会话，SSH 断开不受
  影响），node-ips 意外退出后按 `RESTART_DELAY` 自动重启；守护进程本身用 `kill` 正常停止。
  `start` / `boot` 幂等：守护已在运行时不会重复启动。
- **健康检查**：守护进程另起一个子进程，每 `HEALTH_CHECK_INTERVAL` 秒（默认 1 小时）向本机
  `127.0.0.1:PORT` 发一个请求（HTTPS 时跳过证书校验，不依赖 curl）。能收到任意 HTTP 响应即健康；
  第一次无响应则 5 秒后复查，连续 2 次无响应即视为“进程还在但卡死”，停止它并按正常流程重启，
  日志中记为“健康检查：连续 2 次无响应”。`status` 中能看到健康检查的间隔。
- **为什么默认不用 pm2**：pm2 需要全局安装（`npm i -g pm2`）并常驻一个守护进程，开机自启靠
  `pm2 startup` 生成的系统服务（在没有 systemd 的容器里通常不可用），开机延迟秒数和定时健康检查
  都没有现成开关；`startup.sh` 零依赖，正好覆盖这些需求。已经在用 pm2 的可以直接
  `pm2 start index.js --name node-ips --restart-delay 3000`，功能不受影响，但不要和
  `startup.sh` 同时运行（会提示端口被占用）。
- **开机自启**：在当前用户的 crontab 中写入一行（带 `node-ips-autostart` 标记，撤销时按标记识别）：

  ```
  @reboot /bin/bash "/你的路径/node-ips/startup.sh" boot >/dev/null 2>&1 # node-ips-autostart
  ```

  `boot` 动作先 `sleep $BOOT_DELAY` 再执行启动。
- **运行时文件**（都在项目目录的 `run/` 下，`restore` 后日志保留，其余自动清理）：

  | 文件 | 用途 |
  | ---- | ---- |
  | `run/node-ips.log` | node-ips 与守护进程的日志（超过 1 MB 轮转为 `node-ips.log.1`） |
  | `run/guard.pid` / `run/node.pid` | 守护进程 / node-ips 进程 PID |
  | `run/node.bin` | 自动检测到的 node 路径 |
  | `run/restarts` | 累计重启次数 |

- **建议以 root 运行**：读取 `/etc/ssl/cloudflare` 下的私钥、以及监听 1024 以下端口（如 443）都需要
  root；`8443` 等高端口不要求 root。`sudo ./startup.sh` 写入的是 **root** 的 crontab；若换用户运行，请先 `restore`。

### 5. 常见问题

| 现象 | 原因与处理 |
| ---- | -------- |
| `未检测到 crontab 命令` | 系统没有 cron：Debian/Ubuntu `apt install cron`，CentOS `yum install cronie`，Alpine `apk add dcron`，然后重新运行 `sudo ./startup.sh` |
| `cron 服务似乎没有在运行` | `systemctl enable --now cron`（或 `service cron start`） |
| `尚未安装依赖` | 先在项目目录执行 `npm install` |
| `未找到 node 可执行文件` | 安装 Node.js >= 24，或在脚本顶部设置 `NODE_BIN` 后重试 |
| `端口 xxx 已被占用` | 已有别的 node-ips / 程序占用该端口：`sudo ./startup.sh status` 查看是否已有实例，或修改 `PORT` |
| node-ips 频繁重启 | 多为配置问题（证书路径 / 权限、`.env` 格式）。查看 `sudo ./startup.sh status` 或 `run/node-ips.log` 末尾的原因，修正后执行 `sudo ./startup.sh restart` |
| 日志出现“健康检查：连续 2 次无响应” | node-ips 进程曾卡死（事件循环被阻塞等），守护进程已自动重启它。若频繁出现，请把日志发给开发者排查；临时可把 `HEALTH_CHECK_INTERVAL` 设为 `0` 关闭检查 |
| `status` 提示“发现 N 个遗留的守护子进程” | 守护进程曾被异常终止（如 `kill -9`），它拉起的健康检查子进程会短暂残留（最多 30 秒自行退出）。执行 `sudo ./startup.sh close` 或重新 `start` 会立即清理 |
| 项目目录搬家后开机不自启 | crontab 里记录的是旧路径，在新目录重新执行 `sudo ./startup.sh` 即可（旧行会被自动替换） |
| 修改了 `.env` | 执行 `sudo ./startup.sh restart` 生效 |

## 八、订阅与节点使用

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

**节点链接中的参数：**

- `security=tls|none`、`sni`、`host`、`path`、`fp=chrome`（TLS 时伪装 Chrome 指纹）；
- `alpn=http%2F1.1`（仅 `security=tls` 时携带）：WebSocket 必须走 HTTP/1.1，而 Chrome 指纹默认
  会宣告 `h2`，经 Cloudflare 时部分客户端会被协商成 h2 导致握手失败；显式声明 `http/1.1`
  可以避免这个问题（新版 Xray 内核对 WebSocket 本来也默认 `http/1.1`，带上只是更保险）；
- `allowInsecure=1`：仅“未配置 `DOMAIN` 且 `TLS_ENABLE=true`”时携带（见第六节第 8 条）。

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

## 九、与 node-ws 的主要差异

| 差异点 | node-ws | node-ips |
| ------ | ------- | -------- |
| 协议 | VLESS + Trojan + Shadowsocks | 仅 VLESS + Trojan |
| HTTPS | 不支持（仅 HTTP，TLS 依赖反代 / CDN） | 内置 HTTPS（`TLS_*` 三参数，可直接用 Cloudflare Origin 免费证书） |
| 域名解析 | 只用 DoH 查 A 记录（拿到 IPv4 地址，纯 IPv6 主机连不出去） | 系统 DNS 优先、IPv6 优先（适配 DNS64 / NAT64 的纯 IPv6 VPS），系统 DNS 不可用时才 DoH 兜底（AAAA 优先） |
| 守护 / 开机自启 | 无（依赖 pm2 / systemd） | 自带 `startup.sh`（守护 + 每小时健康检查 + 延迟开机自启 + status/close/restore） |
| 哪吒探针 | 支持（NEZHA_SERVER / NEZHA_PORT / NEZHA_KEY） | 已移除 |
| 自动保活 | 支持（AUTO_ACCESS） | 已移除 |
| 配置方式 | 仅环境变量 | `.env` 文件 + 环境变量双支持（Node >= 24 内置 loadEnvFile） |
| Node 版本 | >= 14 | >= 24 |
| 节点命名 | `NAME-国家代码-ISP` | `NAME-国家代码-协议`（如 `VPS-FR-VLESS`） |
| 代码组织 | 单段式长函数 | 按职责拆分函数，含详细中文注释 |
| 其他 | - | 修复公网 IP 获取失败时的兜底域名拼写；订阅路径支持查询参数；端口占用等监听失败时给出可读提示 |

## 十、注意事项与免责声明

1. 本项目仅供学习与研究网络协议技术使用，请遵守所在地区的法律法规，
   不得用于任何非法用途；
2. 使用免费 PaaS 平台时请控制流量与并发，避免账号被封禁；
3. `README.md` 为说明文件，部署时请不要上传到平台；
4. `DOMAIN` 建议填写已反代或套了 CDN 的域名；直连 IP 模式安全性与抗封锁能力较弱，
   启用 HTTPS 时请配置 `DOMAIN` 并通过 Cloudflare 代理使用；
5. 私钥文件权限务必保持 `600` 且属主为运行 node-ips 的用户，不要上传到仓库或公开位置
   （`.env`、`run/` 已在 `.gitignore` 中忽略）。

## 十一、开源协议说明（基于 GPL）

本项目基于 `eooce/node-ws`（GPL-3.0）精简重写，同样遵循 **GNU 通用公共许可证
（GPL-3.0）** 发布：

1. 你可以自由地使用、复制、修改和分发本项目，前提是保留原作者信息及本协议内容；
2. 修改后的版本也必须以相同协议开源；
3. 未经原项目原作者明确授权，不得将本项目或其任何部分用于商业用途。

原项目地址：https://github.com/eooce/node-ws
