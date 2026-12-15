# Codex Promptor 从零安装与远程使用指南

从安装 Git、Node.js、PowerShell 和 Codex CLI 开始，到本地启动、更新，以及可选的远程访问。命令核对日期：**2026-11-14**。

Codex Promptor 使用网页管理 Codex / Claude Code / Cursor CLI 的终端、执行队列与最终回答；也可以只打开 PowerShell。使用相应代理仍需自己的账号、授权和网络连接。

> **安全提示：本工具可以在运行它的电脑上执行命令、读写文件。不要把未受保护的页面暴露到公网，不要将隧道 token、认证文件或加密密钥发到公开聊天、截图或仓库。**

## 1. 先选自己的系统

| 系统 | 安装入口 | 终端要求 |
| --- | --- | --- |
| Windows 11，或仍受支持的 Windows 10 环境 | [第 2 节](#2-windows从零安装) | 系统自带 Windows PowerShell 5.1 即可；PowerShell 7 可选 |
| macOS 15 或更新版本，Apple Silicon / Intel | [第 3 节](#3-macos从零安装) | Terminal；另装 PowerShell 7 |
| Ubuntu 24.04 / Debian 12，x86_64 | [第 4 节](#4-linux参考安装步骤) | Bash；另装 PowerShell 7 |

Linux 下文是依据上游官方说明给出的**参考步骤，本项目尚未完成 Linux 全流程实机验证**。其他发行版、ARM Linux、WSL、容器和无图形界面的环境不在本文从零安装范围内。

开始前请注意：

- **Node.js 使用 24.x。** 项目当前要求 `>=22 <25`；不要直接安装浮动的“最新版”或不指定版本的 LTS，以免装到 Node 26 或后续版本。
- 代码块使用 `powershell`、`bash` 等语言标记进行**命令语法高亮**；复制块内命令即可，不要附带终端的 `PS>`、`$` 提示符。
- 按顺序逐段执行。报错时先处理，不要继续执行后续步骤；出现图形安装器时，**等待安装完成**再继续。
- 安装软件可能要求管理员授权；**平时不要用管理员/root 身份运行 Promptor**。
- 下载需要访问 GitHub、npm、Node.js、Microsoft 等站点。下载失败先检查网络，不要关闭 TLS 校验或换用不明镜像脚本。
- **使用 VPN/代理时，若浏览器能访问，但 winget、Git 或 npm 在终端下载失败，请开启代理客户端的 TUN Mode（虚拟网卡模式，部分客户端称“增强模式”）后重试。** 仅开启浏览器代理或系统代理不保证终端流量也被接管；按客户端提示启用所需服务/网卡权限，并确认节点和分流规则有效。已经接管终端流量的全隧道 VPN 不必额外开启 TUN；Promptor 本身仍以普通用户运行。
- 公共仓库的 `git clone` 不需要 GitHub 账号、SSH 密钥，也不需要先设置 `git user.name`。

TUN 模式说明参考：[Clash Verge Rev 项目中的系统代理与 TUN 提示](https://github.com/clash-verge-rev/clash-verge-rev/blob/dev/src/locales/zh/home.json)。具体开关名称和权限要求以所用客户端为准，不需要所有 VPN 都具备同名开关。

## 2. Windows：从零安装

### 2.1 安装 Git 和 Node.js 24

开始菜单搜索并打开 **Windows PowerShell**，先检查 Windows 包管理器：

```powershell
winget --version
```

若找不到 `winget`，先从 Microsoft Store 安装或更新微软的 [应用安装程序（App Installer）](https://apps.microsoft.com/detail/9nblggh4nns1)，然后完全关闭并重开 PowerShell。受组织管理的电脑可能需要管理员协助。

**尚未安装 Node.js 的电脑执行：**

```powershell
winget install --id Git.Git --exact --source winget
winget install --id OpenJS.NodeJS.LTS --exact --version 24.22.1 --source winget
```

这里有意固定 winget 已发布的 Node 24 版本；`OpenJS.NodeJS.24` 不是本文使用的包 ID。若包源以后不再提供该补丁版本，从 [Node 24 官方目录](https://nodejs.org/download/release/latest-v24.x/)下载相应架构的 `.msi`：普通 Intel/AMD 电脑选 `x64.msi`，Windows on ARM 选 `arm64.msi`，**不要改成安装 Node 26**。

**安装完成后，完全关闭终端应用，再重新打开。** 在新开的 PowerShell 中检查：

```powershell
git --version
node --version
npm.cmd --version
```

`node --version` 应显示 `v24.x.x`。机器原来已有更高版本时，winget 不一定替你降级；请使用已有版本管理器切换到 24，或参考[第 10.1 节](#101-node-版本不正确)。

来源：[winget 安装说明](https://learn.microsoft.com/en-us/windows/package-manager/winget/install)、[Node 24.22.1 包清单](https://github.com/microsoft/winget-pkgs/blob/master/manifests/o/OpenJS/NodeJS/LTS/24.22.1/OpenJS.NodeJS.LTS.installer.yaml)。

### 2.2 安装并登录 Codex CLI

**继续在普通 PowerShell 中执行：**

```powershell
npm.cmd install -g @openai/codex
codex.cmd --version
codex.cmd login
codex.cmd login status
```

`login` 会引导浏览器登录，按官方提示完成。`login status` 只检查本机登录信息，不代表账号服务一定可达。Windows 命令特意使用 `.cmd`，避免 npm/Codex 的 `.ps1` 包装被执行策略拦截。

安装 Codex 桌面应用不等于安装了这里需要的 **Codex CLI**。只使用普通 PowerShell 页签可跳过 Codex；使用其他代理时，需要另装并登录对应 CLI，不能用 Codex 登录代替。

来源：[Codex CLI 官方安装说明](https://learn.chatgpt.com/docs/codex/cli)、[Codex 认证说明](https://learn.chatgpt.com/docs/auth)。

### 2.3 下载并启动 Promptor

下面把应用放进当前用户的 `Projects\codex_promptor`，不要求电脑有 D 盘：

```powershell
New-Item -ItemType Directory -Path "$env:USERPROFILE\Projects" -Force | Out-Null
Set-Location "$env:USERPROFILE\Projects"
git clone https://github.com/xpc16/Codex-Promptor.git codex_promptor
Set-Location .\codex_promptor
node start.mjs
```

若目标文件夹已经存在，**不要覆盖或重新克隆进去**；进入原仓库，按[第 6 节](#6-日常启动停止与更新)更新。

首次启动自动检查并安装 npm 依赖、构建网页和服务端。等终端显示本地地址后，浏览器通常会自动打开：

**[http://127.0.0.1:4317/](http://127.0.0.1:4317/)**

若未自动打开，手动访问该地址。不要关闭启动窗口；要主动停止，在启动窗口按 **Ctrl+C**，等待退出。

Windows 不必另装 PowerShell 7。确有其他用途时才安装：

```powershell
winget install --id Microsoft.PowerShell --exact --source winget
```

## 3. macOS：从零安装

本节使用官方安装包，**不要求预先安装 Homebrew**。在“应用程序 → 实用工具 → 终端（Terminal）”执行，PATH 设置按 macOS 默认的 zsh 编写。

### 3.1 安装 Git 和编译工具

```bash
xcode-select --install
```

在弹出的系统窗口完成 Command Line Tools 安装，然后检查：

```bash
git --version
```

若提示工具已经安装，可直接继续。[Git 官方 macOS 安装说明](https://git-scm.com/install/mac)。

### 3.2 安装 Node.js 24

以下是同时适用于 Apple Silicon 和 Intel 的官方 `.pkg`：

```bash
promptor_node_pkg_dir="$(mktemp -d)"
curl -fL "https://nodejs.org/dist/v24.22.3/node-v24.22.3.pkg" \
  -o "$promptor_node_pkg_dir/node.pkg"
open "$promptor_node_pkg_dir/node.pkg"
```

**等待安装器完成。** 已有 nvm、fnm 或 Homebrew 管理的 Node 时，请使用原管理器安装/切换 **24.x**，不要叠加安装包。Homebrew 使用 `node@24`，它是 keg-only，需要按公式说明设置 PATH，不能用 `brew install node` 代替。

来源：[Node 24 官方下载目录](https://nodejs.org/download/release/latest-v24.x/)、[Homebrew node@24 说明](https://formulae.brew.sh/formula/node@24)。

### 3.3 安装 PowerShell 7

Promptor 在 macOS 启动终端需要 `pwsh`。下面自动选择 Apple Silicon 的 `arm64` 或 Intel 的 `x64` 包：

```bash
promptor_pwsh_pkg_dir="$(mktemp -d)"
case "$(uname -m)" in
  arm64) promptor_pwsh_arch=arm64 ;;
  x86_64) promptor_pwsh_arch=x64 ;;
  *) printf 'Unsupported architecture\n'; exit 1 ;;
esac
curl -fL "https://github.com/PowerShell/PowerShell/releases/download/v7.6.6/powershell-7.6.6-osx-${promptor_pwsh_arch}.pkg" \
  -o "$promptor_pwsh_pkg_dir/powershell.pkg"
open "$promptor_pwsh_pkg_dir/powershell.pkg"
```

**等待安装完成，关闭并重开 Terminal。** 在新终端检查：

```bash
export PATH="$PATH:/usr/local/bin"
node --version
npm --version
pwsh --version
git --version
```

这里把 `/usr/local/bin` 追加到 PATH，不覆盖版本管理器的优先级。已有 nvm/fnm 的用户先执行自己的 `nvm use 24` / `fnm use 24`。Node 应为 `v24.x.x`，PowerShell 应为 7.x。不要在 Rosetta 终端混装不匹配的架构；无法确定时参照[微软 macOS 官方安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/install-powershell-on-macos?view=powershell-7.6)。

### 3.4 安装并登录 Codex CLI

**按本节使用 Node 官方 PKG 新安装的用户**，先将 npm 全局安装目录设为自己的目录，避免 `sudo npm` 和权限错误：

```bash
mkdir -p "$HOME/.local/bin"
npm config set prefix "$HOME/.local"
printf '\nexport PATH="$HOME/.local/bin:/usr/local/bin:$PATH"\n' >> "$HOME/.zprofile"
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
```

PATH 写入只需做一次。**已有 nvm/fnm 的用户不要执行 `npm config set prefix`**，直接使用其管理的 Node 24；自定义 npm prefix 可能与版本管理器冲突。

安装并登录：

```bash
npm install -g @openai/codex
codex --version
codex login
codex login status
```

若未弹出登录页，按 CLI 提示操作；不要分享或拷贝别人账号的认证文件。来源：[Codex CLI](https://learn.chatgpt.com/docs/codex/cli)、[npm 全局目录](https://docs.npmjs.com/cli/v11/configuring-npm/folders/#executables)。

### 3.5 下载并启动 Promptor

```bash
mkdir -p "$HOME/Projects"
cd "$HOME/Projects"
git clone https://github.com/xpc16/Codex-Promptor.git codex_promptor
cd codex_promptor
node start.mjs
```

首次启动自动安装依赖并构建。`node start.mjs` 在 macOS 默认后台运行，**不会自动打开浏览器**；准备好后手动打开：

```bash
open http://127.0.0.1:4317/
```

查看日志或主动停止，先进入仓库目录：

```bash
tail -n 80 logs/promptor.log
node start.mjs stop
```

想前台运行、直接看错误：先停止已有后台实例，再执行 `node start.mjs fg`；按 Ctrl+C 停止前台实例。不要同时启动两份服务。

## 4. Linux：参考安装步骤

以下限定 **Ubuntu 24.04 / Debian 12 的 x86_64 电脑，在 Bash 中执行**。需要普通用户具备 sudo 权限；不要在 root shell 下安装 npm 全局工具。

### 4.1 安装 Git、下载和编译工具

```bash
sudo apt-get update
sudo apt-get install -y git curl wget ca-certificates python3 build-essential
```

### 4.2 使用 nvm 安装 Node.js 24

```bash
mkdir -p "$HOME/.nvm"
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh \
  | NVM_DIR="$HOME/.nvm" PROFILE="$HOME/.bashrc" bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install 24
nvm alias default 24
nvm use 24
node --version
npm --version
```

安装器将初始化写进 `.bashrc`；本段也立即初始化当前终端。后续从已加载 nvm 的终端启动。不要把 macOS 的 `npm config set prefix` 复制到这里。来源：[nvm 官方说明](https://github.com/nvm-sh/nvm)。

### 4.3 安装 PowerShell 7：按系统二选一

**只在 Ubuntu 24.04 执行：**

```bash
promptor_ms_dir="$(mktemp -d)"
wget -q https://packages.microsoft.com/config/ubuntu/24.04/packages-microsoft-prod.deb \
  -O "$promptor_ms_dir/packages-microsoft-prod.deb"
sudo dpkg -i "$promptor_ms_dir/packages-microsoft-prod.deb"
sudo apt-get update
sudo apt-get install -y powershell
```

**只在 Debian 12 执行，不要再执行上面的 Ubuntu 命令：**

```bash
promptor_ms_dir="$(mktemp -d)"
wget -q https://packages.microsoft.com/config/debian/12/packages-microsoft-prod.deb \
  -O "$promptor_ms_dir/packages-microsoft-prod.deb"
sudo dpkg -i "$promptor_ms_dir/packages-microsoft-prod.deb"
sudo apt-get update
sudo apt-get install -y powershell
```

检查并安装 Codex（**npm 命令不加 sudo**）：

```bash
git --version
pwsh --version
npm install -g @openai/codex
codex --version
codex login
codex login status
```

来源：[微软 Ubuntu 安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/install-ubuntu?view=powershell-7.6)、[微软 Debian 安装说明](https://learn.microsoft.com/en-us/powershell/scripting/install/install-debian?view=powershell-7.6)。系统版本不同，请使用对应官方说明，不能直接套用以上仓库 URL。

### 4.4 下载并启动

```bash
mkdir -p "$HOME/Projects"
cd "$HOME/Projects"
git clone https://github.com/xpc16/Codex-Promptor.git codex_promptor
cd codex_promptor
node start.mjs
```

有桌面的电脑手动打开 **http://127.0.0.1:4317/**。日志和停止方式同 macOS。Linux 不支持本工具的原生文件夹选择器，请直接输入工作目录。

## 5. 第一次创建对话

1. 在左侧控制台栏新建对话，选择 **Codex**。
2. 输入已有的本地工作目录。“本地”是**运行 Promptor 的电脑**，不是手机或访问网页的另一台电脑。例如 Windows 填 `C:\Users\你的用户名\Projects\demo`，macOS 填 `/Users/你的用户名/Projects/demo`；目录必须已存在。
3. 选择新建会话；只有恢复已有会话才填对应代理的 Session ID。不同代理的会话 ID 不能混用。
4. 点击确认并打开，等待连接。加入简单测试 prompt，例如“请只回复：连接成功”。
5. 点击执行队列的**开始**，确认得到最终回答。**添加 prompt 默认不自动开始**；未连接的页签也可以保存待执行条目，但不能执行。

Windows/macOS 在这台电脑自己的 `127.0.0.1` 页面上可以调用原生文件夹选择器；远端页面须输入路径，无法弹出另一台电脑的系统选择窗口。

只使用普通终端，可选 PowerShell；使用 Claude Code 或 Cursor CLI，先按各自官方文档安装，并在同一用户下验证命令和登录，再选择对应代理。

## 6. 日常启动、停止与更新

### 6.1 再次启动

首次运行后，在项目根目录找到 **Codex Promptor** 快捷方式（Windows `.lnk`、macOS `.command`、Linux `.desktop`）。可复制到桌面，双击启动并打开本机页面。Linux 桌面环境可能要求先选择「允许启动」。已有快捷方式不会被覆盖。若移动项目或更换 Node 路径，删除项目中的旧快捷方式，用下面的命令重新生成，再复制到桌面。

**Windows，普通 PowerShell：**

```powershell
Set-Location "$env:USERPROFILE\Projects\codex_promptor"
node start.mjs
```

**macOS / Linux，Terminal / Bash：**

```bash
cd "$HOME/Projects/codex_promptor"
node start.mjs
```

使用 nvm 的终端若尚未初始化，先加载 nvm、执行 `nvm use 24`。启动脚本继承当前终端的 PATH，不会替你初始化版本管理器。

### 6.2 更新应用

**自动更新**：通过 Git 克隆且 `main` 跟踪 `origin/main` 时，先启动服务，再下载更新。本次不切换版本。连接失败或 10 秒超时只在终端提示，不重试。下一次启动会先在本地快进到上次下载的版本，再检查依赖和构建。已跟踪文件有本地修改或分支已分叉时不会强行合并。单次跳过应用和下载用 `node start.mjs --no-update`。ZIP 副本不自动更新。

**手动立即更新**（包括从旧启动脚本迁移）：

先结束重要任务并停止应用：Windows 在启动窗口按 Ctrl+C；macOS/Linux 运行 `node start.mjs stop`。如果提示仍在退出，等待并检查日志，不要立刻启动第二份实例。

**Windows：**

```powershell
Set-Location "$env:USERPROFILE\Projects\codex_promptor"
git status --short
```

**macOS / Linux：**

```bash
cd "$HOME/Projects/codex_promptor"
git status --short
```

若显示自己修改过的代码或文档，先保存/处理，**不要用 `git reset --hard` 强行清理**。干净的安装副本继续：

```bash
git pull --ff-only
```

此条 Git 命令在 PowerShell 中也相同。成功后按第 6.1 节启动；脚本根据依赖和源码变化自动同步依赖、重新构建。

**不要在服务运行时替换依赖；不要把直接运行 `node dist/server/main.js` 当作更新步骤，它不会自动构建。**

Codex CLI 与 Promptor 分别更新。需要更新 CLI 时，先停用相关对话，执行本系统前面的 `npm install -g @openai/codex`（Windows 用 `npm.cmd`），在独立终端验证版本、登录和新建会话，再重开 Promptor。不要顺带把 Node 升到不支持的主版本。

### 6.3 关闭网页和后台运行

普通单设备模式下，最后一个网页断开 **30 秒**后，服务默认退出并终止仍在运行的对话；重新启动时恢复之前打开的对话，执行队列保持暂停。启用定时器/尚未结束的定时任务，以及多设备 hub/member 有后台保活，不适用普通网页退出规则。

如果明确需要单设备在无人打开网页时继续运行，**在启动它的同一个终端**设置：

**Windows：**

```powershell
$env:CODEX_PROMPTOR_AUTO_EXIT = '0'
node start.mjs
```

**macOS / Linux：**

```bash
CODEX_PROMPTOR_AUTO_EXIT=0 node start.mjs
```

先进入仓库；已有实例需停止后重新启动，设置才生效。这不是开机自启配置，也不能阻止电脑睡眠、关机或 Windows 启动终端被关闭。长期远程运行须保持主机开机、联网、不睡眠；**cloudflared 自启不等于 Promptor 自启**。

## 7. 可选：从手机或另一台电脑访问

**先完成本机第 5 节测试，再做远程。** 服务默认只监听 `127.0.0.1:4317`，不能直接在手机打开 `http://192.168.x.x:4317`；不要为省事把终端端口暴露到公网。

先确定连接方式，二者不是一回事：

| 目标 | 需要什么 | 不需要什么 |
| --- | --- | --- |
| A. 用专属地址访问自己的电脑 | 独立子域名、该电脑的 Tunnel token、Access 允许的邮箱 | 公网 IP、路由器端口转发；由朋友配置隧道时不必自己有 Cloudflare 账号 |
| B. 加入已有多设备工作区 | 工作区入口与加入码；必要的 Access 凭证由管理员提供 | 通常不必给每台成员电脑再装 cloudflared、申请子域名 |

### 7.1 方式 A：独立隧道的准备工作

请域名管理员先完成：

- 创建这台电脑专用的远程管理隧道，提供 **Tunnel token**。
- 设置公开主机名（如 `friend.example.com`）转发到 **`http://127.0.0.1:4317`**。
- 为该域名配置 **Cloudflare Access**，仅允许指定邮箱/身份，验证未登录时不能进入应用。

示例域名和 token 必须替换为真实值。**不要让多台独立电脑共用一个 Tunnel token**：这是隧道副本分流，不会汇总各电脑的标签页，可能把请求送到不同机器。

在仓库根目录配置 `data/private/remote-access.json`，允许自己的主机名：

```json
{
  "trustedHosts": ["friend.example.com"]
}
```

主机名不写 `https://`、路径或末尾 `/`。**该配置只是 Host/Origin 校验，不是身份认证，不能替代 Access。** 文件已存在时，只编辑/合并数组，保留原配置；改后重启 Promptor。

**仅首次且该文件不存在时，Windows 可在仓库根目录创建**（UTF-8 无 BOM，兼容 PowerShell 5.1）：

```powershell
New-Item -ItemType Directory -Path .\data\private -Force | Out-Null
$promptorConfigPath = Join-Path (Get-Location) 'data\private\remote-access.json'
if (Test-Path -LiteralPath $promptorConfigPath) {
    Write-Warning 'Config already exists; edit and merge it instead.'
} else {
    $promptorConfig = @{ trustedHosts = @('friend.example.com') } | ConvertTo-Json
    [IO.File]::WriteAllText($promptorConfigPath, $promptorConfig, [Text.UTF8Encoding]::new($false))
}
```

macOS/Linux 可用编辑器创建同样的 UTF-8 JSON。不要误保存为 `.json.txt`。

### 7.2 安装 cloudflared：选择自己的系统

**Windows，普通 PowerShell 安装，完成后重开终端：**

```powershell
winget install --id Cloudflare.cloudflared --exact --source winget
```

**macOS，无需 Homebrew，下载对应架构的官方程序：**

```bash
promptor_cf_dir="$(mktemp -d)"
case "$(uname -m)" in
  arm64) promptor_cf_arch=arm64 ;;
  x86_64) promptor_cf_arch=amd64 ;;
  *) printf 'Unsupported architecture\n'; exit 1 ;;
esac
curl -fL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${promptor_cf_arch}.tgz" \
  -o "$promptor_cf_dir/cloudflared.tgz"
tar -xzf "$promptor_cf_dir/cloudflared.tgz" -C "$promptor_cf_dir"
sudo mkdir -p /usr/local/bin
sudo install -m 755 "$promptor_cf_dir/cloudflared" /usr/local/bin/cloudflared
```

已有 Homebrew 可改用 `brew install cloudflared`，二选一，不必重复安装。

**Ubuntu / Debian x86_64：**

```bash
promptor_cf_dir="$(mktemp -d)"
curl -fL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb \
  -o "$promptor_cf_dir/cloudflared.deb"
sudo dpkg -i "$promptor_cf_dir/cloudflared.deb"
```

来源：[Cloudflare 官方跨平台下载](https://developers.cloudflare.com/tunnel/downloads/)。Linux ARM 等其他架构须选对应包，不能使用以上 amd64 文件。

### 7.3 用 token 注册隧道服务

**以下占位字符串必须替换；token 是秘密凭证。** 远程管理隧道有 token 即可，无需再执行 `cloudflared tunnel login`，也不需要创建 `cert.pem` 或 `config.yml`。

先确认没有在用的 cloudflared 服务；**已有服务不要直接覆盖或卸载**，它可能负责别的应用，应请管理员确认。

**Windows：另外打开“以管理员身份运行”的 PowerShell，只在这里注册服务：**

```powershell
cloudflared.exe --version
cloudflared.exe service install 'PASTE_YOUR_TUNNEL_TOKEN_HERE'
Get-Service Cloudflared
```

**macOS：**

```bash
/usr/local/bin/cloudflared --version
sudo /usr/local/bin/cloudflared service install 'PASTE_YOUR_TUNNEL_TOKEN_HERE'
sudo launchctl list | grep 'com.cloudflare.cloudflared'
```

用 Homebrew 安装时，服务安装命令改为 `sudo "$(command -v cloudflared)" service install 'PASTE_YOUR_TUNNEL_TOKEN_HERE'`。

**Ubuntu / Debian（systemd）：**

```bash
cloudflared --version
sudo cloudflared service install 'PASTE_YOUR_TUNNEL_TOKEN_HERE'
systemctl is-active cloudflared
```

这些操作只注册/启动**隧道**，Promptor 仍须按第 6 节运行。token 会出现在本地命令历史/服务配置中，应保护设备账户；泄露后请管理员轮换。另有[Windows 已有 cloudflared 服务维护说明](./CLOUDFLARED_MAINTENANCE.md)，面向已配置 token-file 的服务，不能直接套用到 macOS/Linux 或尚未配置的服务。

来源：[Cloudflare 创建隧道与服务安装](https://developers.cloudflare.com/tunnel/get-started/)、[Tunnel token 权限](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/)。

### 7.4 用远端浏览器访问

主机保持运行，用手机打开管理员给的 **HTTPS** 地址，按 Access 页面输入获准邮箱、接收验证码并登录。

验证码是一次性凭证，通常 10 分钟有效；申请新码后用最新一封。失败时检查邮箱是否获准、浏览器是否允许站点 cookie；邮件安全扫描也可能影响验证码使用。仍失败请管理员看 Access 日志，不要删除门禁绕过问题。[Cloudflare 验证码说明](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)。

### 7.5 方式 B：加入已有多设备工作区

1. 在自己的电脑按第 2/3/4 节安装并启动 Promptor。
2. 请入口管理员在多设备设置中“添加设备”，生成加入码。如果入口受 Cloudflare Access 保护，管理员须先为成员创建 **Access Service Token**，加入该 Access 应用的 **Service Auth** 策略，再在“添加设备”中填写 Token ID/Secret，使凭证随加入码携带。后台连接不能用邮箱验证码代替服务凭证。
3. 在自己电脑的本机页面打开控制台栏底部的多设备设置，选择加入已有工作区，粘贴加入码。连接成功后即可从共享入口查看在线设备和标签页，没有额外的管理员审批步骤。

加入码不是 Tunnel token，不要填进 `cloudflared service install`；它可能包含服务凭证，也须当作秘密保管。

**这是互信共享，不是多租户私有隔离。** 共享入口的授权使用者可能查看和操作各成员电脑的对话/终端，不要把不互信的设备加入同一工作区。工作目录、CLI 登录和文件仍属于各自设备，不会自动复制。加密也要逐台配置。

管理员参考：[Cloudflare Access Service Token 官方说明](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)。

## 8. 可选：端到端加密

Access 是“谁能进页面”，端到端加密是“应用内容在传输中是否额外加密”，不能互相替代。

在**运行 Promptor 的电脑自己的 `127.0.0.1` 页面**新建标签，将代理类型选为“端到端加密”，按页面提示在路径/密钥输入位置设置强密钥并确认打开。每台设备同时只有一个加密开关；远端不能替你开启、更改或删除。

远端使用 HTTPS 打开后，输入同一密钥，核对本机/远端显示的指纹。通过独立可信渠道传递密钥，不要和地址、验证码放在同一公开消息中。

| 操作 | 结果 |
| --- | --- |
| 关闭加密标签 | 停用加密，断开已配对远端；保留密钥，可重新打开 |
| 删除加密标签 | 移除该开关及其保存的密钥 |
| 换浏览器/设备，清除站点数据，使用无痕窗口 | 需要重新输入密钥；不要以浏览器缓存作为唯一备份 |

远端浏览器缓存的是派生密钥 CryptoKey，而非明文口令。加密不是本机磁盘加密，也不能防止受信任终端或前端页面本身被入侵；仍须信任设备、页面来源并保留门禁。更改加密设置会让远端重新连接/解锁。

## 9. 数据、备份与已有会话

- 标签、队列、最终回答等保存在仓库下 `data/`；服务日志在 `logs/`。**更新不要删除 `data/`。**
- 应用停止后备份 `data/`；`data/private/` 含敏感配置/密钥，不要提交 GitHub 或发给别人。CLI 自己的认证和会话目录另行管理，不全在应用目录内。
- Windows 首次启动会尝试后台导出会话清单；macOS/Linux 不自动导出。看到历史不代表 CLI 已安装，恢复执行仍需 CLI 和登录。

需要重新生成会话清单时，在仓库根目录手动运行：

**Windows：**

```powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\export-agent-sessions.ps1
```

**macOS / Linux：**

```bash
pwsh -NoProfile -File ./scripts/export-agent-sessions.ps1
```

这只是生成清单，不会将 CLI 认证、工作目录或整个会话迁移到另一台电脑。

## 10. 常见问题

### 10.1 Node 版本不正确

在**启动应用的同一终端**运行 `node --version`，确认是 24.x。装了多个 Node 时，实际使用的是 PATH 中优先的那个。

Windows 需保留其他版本时，可选 fnm；这是替代方案，不是新装用户必做步骤：

```powershell
winget install --id Schniz.fnm --exact --source winget
```

完全关闭并重开终端，再执行：

```powershell
fnm env --shell powershell | Out-String | Invoke-Expression
fnm install 24
fnm use 24
fnm default 24
node --version
```

以后新终端仍需先执行 `fnm env ...` 初始化，或按 [fnm PowerShell 配置](https://github.com/Schniz/fnm#shell-setup)写入 profile。不要未经确认卸载其他项目在用的 Node。切换 Node 后，正常启动脚本会检查并同步匹配的依赖。

### 10.2 Windows 执行策略与命令找不到

- npm 或 codex 的 `.ps1` 被拦截：使用本文的 `npm.cmd`、`codex.cmd`，不必永久放开系统执行策略。
- 启动请运行 `node start.mjs`，不需要更改 PowerShell 执行策略。
- 安装后找不到命令：完全关闭重开终端，并停止/重开 Promptor；已运行服务不会获得新的 PATH。

**检查 Windows 实际命令位置：**

```powershell
Get-Command node.exe, npm.cmd, git.exe, codex.cmd
npm.cmd prefix -g
Get-ExecutionPolicy -List
```

Windows npm 全局命令位于 `prefix` 目录本身；macOS/Linux 在 `prefix/bin`。检查 PATH，而不是复制账号文件。来源：[PowerShell 执行策略](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies)。

### 10.3 其他故障速查

| 现象 | 处理 |
| --- | --- |
| winget 下载报 `InternetOpenUrl() failed` / `0x80072efd` | 表示无法连接下载服务器，不能仅凭此判定具体原因。若使用 VPN/代理，先确认客户端已开启 **TUN Mode（虚拟网卡/增强模式）** 或已通过其他方式接管终端流量，检查节点和分流规则，再重试失败命令。也可从软件官网下载官方安装包；后续 Node 许可证文字只是正常提示，不代表安装成功。见 [winget 官方错误说明](https://github.com/microsoft/winget-cli/blob/master/doc/troubleshooting/README.md#common-errors) |
| `@xterm/addon-serialize` 等依赖找不到 | 停止应用，拉取最新代码，再正常启动，脚本会修复缺失依赖。仍失败则查看 npm 原始错误；必要时在仓库运行 `npm ci --include=dev --no-audit --no-fund`（Windows 用 `npm.cmd`），再启动。不要删除 lock 文件 |
| `node-pty` / `node-gyp` 构建失败 | 先确认 Node 24 和网络；macOS 确认 Command Line Tools 安装完成，Linux 确认第 4.1 节完成。Windows 若明确提示缺编译工具，按 node-gyp 官方说明安装 Python 和 Visual Studio C++ Build Tools；不用不明“一键修复”脚本 |
| macOS/Linux 页面打开但终端不可用 | 在启动同一终端检查 `command -v node npm pwsh codex`；缺 `pwsh` 时先装 PowerShell 7，再重启应用 |
| `CODEX_NATIVE_EXECUTABLE_NOT_FOUND` | 先独立验证 `codex --version`（Windows 用 `codex.cmd`），确认装在运行服务的同一用户下，再重启 Promptor。看历史不需要 CLI，执行需要 |
| Windows 新建或恢复 Codex 对话报 `CODEX_HOOK_PATH_HAS_SPACES` | 先停止旧 Promptor 后端，在安装目录执行 `git pull --ff-only origin main`，再按第 6.1 节启动。新版支持 Node 或 Promptor 位于含空格路径，即使没有可用的 8.3 短名也不必迁移安装目录；此时需要系统自带的 Windows PowerShell。 |
| Codex 报 `account/read ... workspace routing discovery timed out` | 这是 Codex 登录/账号路由初始化失败，不是 prompt 语法错误。停止失败连接，在独立终端运行 Codex 复测；检查网络、代理和登录，稍后重开。CLI 单独也失败时保留版本及错误，不要反复新建或删除全部历史 |
| `4317` 被占用 / `EADDRINUSE` | 检查是否已有 Promptor 实例，使用原实例或正常停止它；不要结束系统内所有 Node 进程 |
| 本机打不开网页 | 查看启动终端或 `logs/promptor.log` 的原始错误。Windows 保持启动窗口，macOS/Linux 重新运行 `node start.mjs`；仅刷新网页不会启动后端 |
| Cloudflare `1033` | 找不到健康隧道连接：检查主机联网、cloudflared 服务、token/隧道是否匹配，与页面 JS 无关 |
| Cloudflare `502` | 隧道通常已连上，但源站不可达：在隧道所在电脑检查 `http://127.0.0.1:4317/` 和转发地址，确认 Promptor 仍运行 |
| 远端 `401/403` | 区分 Access 身份门禁与应用 Host/Origin 拒绝。检查获准邮箱、cookie、HTTPS 域名与 `trustedHosts` 并重启；不要禁用所有校验 |
| 关网页后远程打不开 | 检查第 6.3 节的 30 秒退出规则；长期运行时应用和隧道都要运行，主机不能睡眠 |

原生编译参考：[node-gyp 官方前置条件](https://github.com/nodejs/node-gyp#installation)。

## 11. 完成检查

- [ ] Git 可用，启动终端的 Node 是 24.x，npm 可用。
- [ ] macOS/Linux 的 `pwsh` 可用；需要 Codex 时，CLI 已安装、登录并可独立启动。
- [ ] 本机 `http://127.0.0.1:4317/` 可打开，测试 prompt 能执行并生成最终回答。
- [ ] 知道正常停止、更新、启动方法，了解关闭网页后的默认退出行为。
- [ ] 使用远程时已配置门禁，未登录不能操作；隧道、应用和主机都保持运行。
- [ ] 知道工作目录属于哪台设备，已保护 token、认证文件与 `data/private/`，重要数据有备份。
