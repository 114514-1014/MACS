# MACS · Multiple Agents Collaborating System

**Windows x64 · v1.0.0**　[使用说明](使用说明.txt) · [发布说明](RELEASE.md) · [非商业许可](LICENSE.txt) · [第三方说明](THIRD-PARTY-NOTICES.txt)

MACS 让 ChatGPT、DeepSeek、MiniMax 和 Kimi 在同一个群聊里协作。你可以只找一位成员读文档，也可以把一个项目交给几位成员，先比较方案，再决定由谁带队。

**MACS is a Windows desktop workspace for collaborating with AI agents.** Invite the agents you need, compare independent proposals, and let them review each other’s plans anonymously. Pick a lead, follow parallel tasks in the chat, then approve files or send them back with feedback.

![四位成员的方案、评分和预估成本](docs/election.png)

*示例项目使用离线模拟数据。图中的分数与成本仅展示界面，不代表模型排名或实际价格。*

## 一个项目怎样在 MACS 里完成

1. **组建群聊**　手动选择成员，按需设置模型、思考强度和工作区权限。拖入文件或粘贴截图，也可以直接发文字。
2. **比较方案**　打开「选举」后直接发送目标。成员各自提交方案，再匿名互评。你能查看评分人和理由，评审成员拿到的是隐去作者的方案。成本估计只供比较，不会发给评审成员。
3. **决定谁带队**　可以等待你选择、限时等待或自动选定。自动模式先比平均分，再比预估成本，最后比较能力。对结果不满意，可以附上修改意见重新选举。
4. **跟进工作**　负责人分配任务，不同成员可以同时处理独立工作。依赖上游结果的任务可能先准备素材，等前置任务通过验收再定稿。执行中直接发消息询问负责人，或用 `@` 指定成员。
5. **检查交付**　展开右下角交付区，按提交人查看文件、预览内容，决定通过或退回。退回时可以补充问题和修改建议。

## 第一次使用

1. 从 Releases 下载 `MACS-v1.0.0-win-x64.zip` 和 `SHA256SUMS.txt`。在下载目录运行 `Get-FileHash -Algorithm SHA256 .\MACS-v1.0.0-win-x64.zip`，核对摘要。本版未签名，请核实来源。
2. **完整解压到新文件夹**，双击 `MACS.exe`。请保留同目录下的文件和子目录。应用包自带 Node.js，无需另装 npm。推荐 Windows 10/11 x64、.NET Framework 4.8、Windows PowerShell 5.1 和 [Microsoft Edge WebView2 常青版运行时](https://developer.microsoft.com/microsoft-edge/webview2/)。
3. 首次启动时选择服务，填入对应 API 密钥。选「下载并接入」或使用兼容的本机客户端「仅接入」。也可以选「稍后设置」，以后从「设置 → 服务连接」进入。**新群成员全部手动勾选**。
4. 在多人群里，**关闭「选举」** 适合聊天或单独提问，**打开「选举」** 后发送普通消息就会启动提案和评审，包含点名和附件的消息也一样。单成员群不显示选举开关。已有项目执行中，追问不会重启选举。
5. 初次尝试可以建一个双人群，选「等待选择」，在空工作区试试这个目标。

> 为社区咖啡店设计开业首周计划，预算 3000 元。按天列出活动、花费和验收指标。

![首次启动时的四家服务接入页](docs/connections.png)

## Quick start

1. Download `MACS-v1.0.0-win-x64.zip` and `SHA256SUMS.txt` from **Releases**. Verify the ZIP, extract the entire archive, then run `MACS.exe`. The app is unsigned. Windows 10/11 x64 with .NET Framework 4.8, PowerShell 5.1 and Microsoft Edge WebView2 is recommended.
2. Connect a provider with your own API key. MACS can download a supported client or reuse a compatible one. You can also use a trusted custom HTTPS endpoint. The ChatGPT member uses Codex CLI with API credentials. ChatGPT subscriptions do not include OpenAI API usage.
3. Add members manually. Turn **Election** off for regular chat or on to start a project with two or more agents. Choose **Wait for me** to review plans before work begins.
4. Use a separate workspace and back up important files. Agents may incur API charges, access files and send content to your providers. Review generated files before using them. MACS is source-available under the PolyForm Noncommercial License 1.0.0.

## 四家服务怎么接入

| 服务 | 按需安装的客户端 | 官方接口 | 自定义接口支持的协议 |
| --- | --- | --- | --- |
| ChatGPT | Codex CLI 0.180.0 | `api.openai.com/v1` | OpenAI Responses |
| DeepSeek | DeepSeek Harness 0.2.1-rc.2 | `api.deepseek.com` | Chat Completions、Messages、Responses |
| MiniMax | MiniMax Code 0.8.4 | `api.minimax.cn/anthropic` | Messages、Chat Completions |
| Kimi | Kimi Code CLI 2.11.1 | `api.moonshot.cn/v1` | Chat Completions、Messages、Responses |

- **官方接口**使用对应开放平台的 API 密钥。ChatGPT 成员通过 Codex CLI 使用 OpenAI API，不需要预先登录 Codex。ChatGPT 订阅不包含 OpenAI API 的用量，Kimi 无需启动桌面版。客户端检查通过只代表程序可用，实际模型权限和额度要以服务商为准。
- **自定义接口**选择与服务商匹配的协议，填写可信的公网 HTTPS 基础地址。请勿附加密钥、查询参数或具体请求路径。按服务商要求填写路径，一般为 `/v1`，Messages 会自动补上 `/v1/messages`。可获取模型列表，也可手动添加模型 ID。第三方接口必须支持所选协议与客户端所需的流式输出、工具等功能。
- **下载依赖**包括 npm、GitHub 和 Kimi 官方 CDN 的固定版本文件，程序会校验下载内容。Kimi 需要 Git Bash，未检测到时可下载 MACS 专用的 MinGit。首次安装请预留网络和磁盘空间。检查不到现有客户端或版本不兼容时可改用官方下载。
- **费用**由服务商收取，程序不附带账号、密钥或额度。保存接入不会发送试聊。DeepSeek 和 MiniMax 官方连接可查询余额，ChatGPT、Kimi 与自定义接口请到对应服务商后台查看。主动获取模型列表会向所填服务发出带密钥的请求。聊天、选举、重试和执行任务都可能增加用量。成本估计只供参考。

## 从提问到验收

- 在成员头像上调整模型和思考档位，从「成员设置」查看能力数据。左下角「个人主页」可改昵称与头像。
- 可以拖入文件、用回形针选择文件或粘贴截图。单条消息至多 10 个文件、单个 25 MiB、合计 50 MiB。办公文档的文字摘录可能不含图表或完整格式。请先检查发送对象与附件内容。
- 多人项目可选择等待、延时或自动选定方案。第一次试用建议选「等待选择」，先看提案和评分，再决定执行哪一份。想生成文件时，在独立的空工作区确认写入权限。
- 展开右下角交付区，检查文件后通过，或附上意见退回。可选建模工具需另外安装 OpenSCAD。

## 数据与权限

默认数据目录为 `%LOCALAPPDATA%\MACS-Desktop-v1`。若不可用，程序可能使用 `%USERPROFILE%\.macs-desktop-v1` 或桌面一级程序目录下的 `MACS-v1-Data`。请先退出旧版并备份数据和工作区，把新包解压到独立目录。

- 使用过早期测试版的用户，请先备份数据和工作区。若服务连接为空，请重新接入。可以复用兼容的客户端。更换服务后，新请求使用另一个客户端会话。
- Kimi 在允许修改时可自动执行工作区内部分常规编辑。覆盖已有文件、执行命令等操作可能在 MACS 中请求确认。请检查每次请求的范围。
- MACS 用 Windows 当前用户的 DPAPI 加密保存接入密钥。服务地址和模型列表作为配置保存在本机。断开会清除当前版本对应的连接文件，保留聊天、客户端及其本地工作数据。换电脑请重新接入。
- 聊天、附件、个人资料、工作文件和日志可能包含明文。对话、任务内容及附件可能发往你选用的服务商。请只提供可共享的数据。反馈问题时请移除密钥、私有路径和聊天内容。
- 客户端的工具权限各不相同。MiniMax 在「仅查看」时使用 `smart` 模式，无法保证严格只读。请备份重要文件，给新项目单独的目录，谨慎授权。
- 桌面宿主使用本机回环服务。若 WebView2 加载失败且本机服务已就绪，可以选「在本机浏览器中打开」。使用期间保持 MACS 窗口开启。请勿对外暴露端口或让浏览器保存密钥。

## 从源码构建

在 Windows x64 上准备 .NET Framework 4.8 及其 64 位 C# 编译器，推荐 PowerShell 7。请按本机脚本策略执行。构建脚本只使用本地文件，不自动下载依赖。可用下面两种方式之一准备运行库。

### 使用官方原件

在源码根目录下创建 `vendor` 文件夹，将下列两个文件放进去。脚本会验证文件及所需 DLL 的 SHA-256。

| 相对于源码根目录的路径 | 来源 |
| --- | --- |
| `vendor/node.exe` | [Node.js 24.21.0 Windows x64](https://nodejs.org/dist/v24.21.0/win-x64/node.exe) · [官方摘要](https://nodejs.org/dist/v24.21.0/SHASUMS256.txt) |
| `vendor/Microsoft.Web.WebView2.1.0.2535.41.nupkg` | [NuGet 上的 Microsoft.Web.WebView2 1.0.2535.41](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.2535.41)，下载原始包 |

在源码根目录运行

```powershell
.\Build.ps1 -RunTests
```

也可通过 `-NodeExe` 和 `-WebView2Package` 指向其他目录中的原件。

### 复用应用包的运行库

先校验并完整解压本版 Windows 应用包，将示例路径改为包含 `MACS.exe` 的文件夹。脚本仅读取其中的 Node.js 和三个 WebView2 DLL。

```powershell
.\Build.ps1 -RuntimeFolder "D:\MACS" -RunTests
```

两种方式都会在 `out/build-*/` 生成应用目录、Windows ZIP 和摘要。`-RunTests` 检查连接保存与切换、存储路径、安装、首次启动和附件。测试使用临时目录和离线数据，无需真实账号。构建按 `files.json` 收集资源，逐一校验 ZIP 内文件。编译时间和程序集标识可能导致不同构建的 EXE 及 ZIP 摘要不同。

## 版本状态和许可

本版本的验证范围和已知限制见 [RELEASE.md](RELEASE.md)。报告问题时，建议提供版本、系统、使用的客户端版本、操作步骤、预期结果与已打码的错误提示。

原作者 **MACS**，出处 **MACS 项目**。项目自有部分采用 [PolyForm Noncommercial License 1.0.0](LICENSE.txt)，允许非商业使用、修改和再分发，以及许可列出的其他用途。分发时须保留 [NOTICE.txt](NOTICE.txt) 中的 `Required Notice:` 行并附上许可全文或链接。此许可限制商用，属于源码公开许可，不符合 OSI 开源定义。第三方组件和服务标识适用各自条款，详见 [第三方说明](THIRD-PARTY-NOTICES.txt)。
