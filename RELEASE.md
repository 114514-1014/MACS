# MACS v1.0.0 · Windows x64

MACS 的首个正式版本。把 ChatGPT、DeepSeek、MiniMax 和 Kimi 邀进一个群聊，让成员提出各自的方案，匿名互评，再由选出的负责人安排分工。你可以在执行中追问进度，最后检查文件、通过交付或反馈修改意见。

**First public release.** MACS brings AI agents into a shared Windows workspace for independent proposals, anonymous peer review, parallel tasks and file review. Bring your own API keys. Download the Windows ZIP below, verify it, extract the entire archive and run `MACS.exe`.

## 下载与启动

- **Windows 用户**下载 `MACS-v1.0.0-win-x64.zip`，用 `SHA256SUMS.txt` 核对 SHA-256，完整解压到新文件夹，双击 `MACS.exe`。不要只取出 EXE。
- **自行构建**可用 `MACS-v1.0.0-source.zip`，解压后按 README 准备运行库。校验文件对应这两份命名的附件。GitHub 自动生成的 Source code 压缩包会有不同的摘要。
- 推荐 Windows 10/11 x64、.NET Framework 4.8、Windows PowerShell 5.1 和 Microsoft Edge WebView2 常青版运行时。本版未进行代码签名，请核对来源并遵循系统安全提示。

## 第一次体验

1. 选择一家服务，填入自己的 API 密钥并「下载并接入」，或复用兼容的本机客户端。可选自定义 HTTPS 接口。ChatGPT 成员通过 Codex CLI 工作，OpenAI API 单独计费。Kimi 使用 Kimi Code CLI，可能还需下载 Git Bash。
2. 手动选择新群成员。只想聊天就关掉「选举」。想看方案对比就选至少两位成员，打开「选举」并直接发送目标。建议初次使用「等待选择」。
3. 选择独立的空工作区。需要生成文件时再允许修改，交付后先检查内容。升级前请备份已有数据和工作区。

## 已知限制

- 群聊、提案、评分和重试都可能产生额外费用。实际用量和权限请查看服务商后台。接入检查不会发送付费试聊。自定义接口需支持所选客户端使用的协议、流式响应和工具。
- 任务依赖和验收会影响并行度。自动返工默认一次，重复未通过的任务可能搁置。恢复时请核对上次反馈，必要时重新说明。即时答复可能落后于实际调度状态，以任务栏和交付文件为准。
- 各客户端的工具权限不同。MiniMax 在「仅查看」下使用 `smart`，无法保证严格只读。重要项目请先备份。对话和附件可能发送给已选服务商。
- 桌面窗口依赖 WebView2。若加载失败且本机服务已经启动，可选「在本机浏览器中打开」，使用期间请保留 MACS 窗口。
- 本版发布检查使用隔离数据与离线测试，未逐一验证所有设备、在线账户或第三方接口。反馈问题时请隐去密钥、聊天内容和本地路径。

原作者 MACS，出处 MACS 项目。项目自有部分使用 PolyForm Noncommercial 1.0.0 许可。非商业修改与分发须遵守许可并保留署名和出处。品牌标识和第三方组件各归其权利人所有。
