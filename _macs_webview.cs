using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("MACS")]
[assembly: System.Reflection.AssemblyProduct("MACS")]
[assembly: System.Reflection.AssemblyCompany("MACS")]
[assembly: System.Reflection.AssemblyCopyright("Copyright (c) 2026 MACS")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.0.0.3")]
[assembly: System.Reflection.AssemblyInformationalVersion("1.0.0")]

namespace MacsApp
{
    // Keep the profile selection separate from WebView initialization. An explicit
    // test path is always exclusive. Never turn a failed test into a real profile.
    internal static class ProfileStorage
    {
        private static bool IsLocalAbsolute(string folder)
        {
            return !String.IsNullOrWhiteSpace(folder) && folder.Length >= 3 &&
                   Char.IsLetter(folder[0]) && folder[1] == ':' && (folder[2] == '\\' || folder[2] == '/');
        }

        internal static string[] Candidates(string forced, string local, string profile,
                                            string desktop, string app)
        {
            if (!String.IsNullOrWhiteSpace(forced)) {
                if (!IsLocalAbsolute(forced))
                    throw new IOException("MACS_V1_DATA_DIR 应指定本机上的完整目录路径。");
                return new[] { Path.GetFullPath(forced) };
            }
            var roots = new List<string>();
            if (IsLocalAbsolute(local)) roots.Add(Path.Combine(local, "MACS-Desktop-v1"));
            if (IsLocalAbsolute(profile)) roots.Add(Path.Combine(profile, ".macs-desktop-v1"));
            // Only a copy in a folder on this user's own desktop may use a
            // portable fallback. Never place data in an arbitrary install folder.
            if (IsLocalAbsolute(desktop) && IsLocalAbsolute(app)) {
                string parent = Path.GetDirectoryName(Path.GetFullPath(app).TrimEnd('\\','/'));
                if (String.Equals(parent, Path.GetFullPath(desktop).TrimEnd('\\','/'), StringComparison.OrdinalIgnoreCase))
                    roots.Add(Path.Combine(app, "MACS-v1-Data"));
            }
            return roots.ToArray();
        }

        private static bool HasProfile(string root)
        {
            // An unsuccessful first launch can leave an empty directory or just
            // logs. Those must not hide a real profile stored in a fallback.
            foreach (string name in new[] { "chats.json", "client-setup.json", "client-setup-v2.json",
                "connection-codex.dpapi", "connection-dsh.dpapi", "connection-mcode.dpapi", "connection-kimi.dpapi", "desktop-preferences.json",
                                          "external-codex.json", "external-kimi.json", "user-profile.json",
                                          "deepseek-provider.dpapi", "minimax-provider.dpapi", "state.json",
                                          "transcript.jsonl", "聊天记录.md" })
                if (File.Exists(Path.Combine(root, name))) return true;
            return Directory.Exists(Path.Combine(root, "chats")) ||
                   Directory.Exists(Path.Combine(root, "clients")) ||
                   Directory.Exists(Path.Combine(root, "client-home"));
        }

        internal static void CheckWritable(string root)
        {
            foreach (string dir in new[] { root, Path.Combine(root, "logs"), Path.Combine(root, "webview") }) {
                Directory.CreateDirectory(dir);
                string file = Path.Combine(dir, ".macs-probe-" + Guid.NewGuid().ToString("N"));
                using (var stream = new FileStream(file, FileMode.CreateNew, FileAccess.Write,
                                                  FileShare.None, 4096, FileOptions.DeleteOnClose)) {
                    stream.WriteByte(1);
                    stream.Flush();
                }
            }
        }

        internal static string Choose(string[] roots, Action<string> check)
        {
            string existing = Array.Find(roots, HasProfile);
            var errors = new List<string>();
            foreach (var root in roots) {
                if (existing != null && !String.Equals(root, existing, StringComparison.OrdinalIgnoreCase)) continue;
                try {
                    check(root);
                    return root;
                }
                catch (UnauthorizedAccessException) { errors.Add(root + "（访问被拒绝）"); }
                catch (System.Security.SecurityException) { errors.Add(root + "（无法访问）"); }
                catch (IOException ex) { errors.Add(root + "\n" + ex.Message); }
            }
            string reason = existing != null ?
                "无法写入已有的MACS 数据目录，已停止启动以保留原有资料。请检查目录权限或磁盘空间。" :
                "无法创建可写的MACS 数据目录。请检查磁盘空间，或把完整程序放到个人桌面的独立文件夹中重试。";
            throw new IOException(reason + "\n\n" + String.Join("\n", errors.ToArray()));
        }

        internal static string Resolve(string app)
        {
            return Choose(Candidates(Environment.GetEnvironmentVariable("MACS_V1_DATA_DIR"),
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), app), CheckWritable);
        }
    }

    static class Program
    {
        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        public static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        public static string DataDir { get; private set; }

        public static void Boot(string msg)
        {
            if (String.IsNullOrEmpty(DataDir)) return;
            try {
                var dir = Path.Combine(DataDir, "logs");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "boot.log"), "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + Environment.NewLine);
            } catch (Exception) {}
        }

        [STAThread]
        static void Main()
        {
            bool created;
            Application.ThreadException += (s, e) => Boot("thread exception: " + e.Exception);
            AppDomain.CurrentDomain.UnhandledException += (s, e) => Boot("unhandled: " + e.ExceptionObject);
            using (var mutex = new Mutex(true, "Local\\MACS-Desktop-v1", out created))
            {
                if (!created) return;
                SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try { DataDir = ProfileStorage.Resolve(BaseDir); }
                catch (Exception ex) {
                    MessageBox.Show(ex.Message, "MACS · 无法使用数据目录",
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                Boot("main start; base=" + BaseDir + " data=" + DataDir);
                try { Application.Run(new MainForm()); }
                catch (Exception ex) {
                    Boot("launch: " + ex.Message);
                    MessageBox.Show("启动程序时遇到问题。\n" + ex.Message + "\n\n日志位置：" + Path.Combine(DataDir, "logs", "boot.log"),
                        "MACS启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
        }

    }

    public class MainForm : Form
    {
        private WebView2 web;
        private Process server;
        private string baseDir;
        private string appDir;
        private string dataDir;
        private string nodeExe;
        private string logFile;
        private int port;
        private string url;
        private bool recovering;
        private Task<bool> waiting;
        private volatile bool listening;
        private Label starting;

        // Keep the native frame for resizing, Snap Layouts, system menu and accessibility.
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int length);

        private sealed class DesktopPreferences
        {
            public bool Remember { get; set; }
            public bool ConfirmClose { get; set; }
            public bool Maximized { get; set; }
            public int Left { get; set; }
            public int Top { get; set; }
            public int Width { get; set; }
            public int Height { get; set; }
            public string WorkspaceParent { get; set; }
            public bool Light { get; set; }

            public DesktopPreferences() { Remember = true; WorkspaceParent = ""; }
        }

        private DesktopPreferences desktop = new DesktopPreferences();
        private string DesktopFile { get { return Path.Combine(dataDir, "desktop-preferences.json"); } }
        private bool pageReady, pickingFolder, english;

        private void ApplyCaption()
        {
            if (!IsHandleCreated || IsDisposed) return;
            try
            {
                bool contrast = SystemInformation.HighContrast;
                int dark = (contrast || desktop.Light) ? 0 : 1;
                int bg = contrast ? -1 : (desktop.Light ? 0xf6f6f6 : 0x1c1c1c);
                int fg = contrast ? -1 : (desktop.Light ? 0x282828 : 0xdadada);
                if (DwmSetWindowAttribute(Handle, 20, ref dark, 4) != 0)
                    DwmSetWindowAttribute(Handle, 19, ref dark, 4);
                DwmSetWindowAttribute(Handle, 35, ref bg, 4);
                DwmSetWindowAttribute(Handle, 36, ref fg, 4);
            }
            catch (DllNotFoundException) {}
            catch (EntryPointNotFoundException) {}
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyCaption();
        }

        protected override void OnSystemColorsChanged(EventArgs e)
        {
            base.OnSystemColorsChanged(e);
            ApplyCaption();
        }

        private void RestoreDesktop()
        {
            try
            {
                var file = new FileInfo(DesktopFile);
                if (!file.Exists || file.Length > 32768) return;
                desktop = new JavaScriptSerializer().Deserialize<DesktopPreferences>(File.ReadAllText(DesktopFile)) ?? new DesktopPreferences();
                if (!desktop.Remember || desktop.Width < 100 || desktop.Height < 100) return;
                var saved = new Rectangle(desktop.Left, desktop.Top, Math.Min(32768,desktop.Width), Math.Min(32768,desktop.Height));
                var screen = Screen.FromRectangle(saved).WorkingArea;
                int width = Math.Max(MinimumSize.Width, Math.Min(screen.Width, saved.Width));
                int height = Math.Max(MinimumSize.Height, Math.Min(screen.Height, saved.Height));
                int x = Math.Max(screen.Left, Math.Min(screen.Right - width, saved.X));
                int y = Math.Max(screen.Top, Math.Min(screen.Bottom - height, saved.Y));
                StartPosition = FormStartPosition.Manual;
                Bounds = new Rectangle(x, y, width, height);
                if (desktop.Maximized) WindowState = FormWindowState.Maximized;
            }
            catch (Exception) { Log("Desktop preferences unavailable. Using defaults."); }
        }

        private bool SaveDesktop()
        {
            if (desktop.Remember)
            {
                Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                if (b.Width >= 100 && b.Height >= 100)
                {
                    desktop.Left = b.X; desktop.Top = b.Y; desktop.Width = b.Width; desktop.Height = b.Height;
                }
                if (WindowState != FormWindowState.Minimized) desktop.Maximized = WindowState == FormWindowState.Maximized;
            }
            else
            {
                desktop.Left = desktop.Top = desktop.Width = desktop.Height = 0;
                desktop.Maximized = false;
            }
            var temp = DesktopFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, new JavaScriptSerializer().Serialize(desktop));
                if (File.Exists(DesktopFile)) File.Replace(temp, DesktopFile, null);
                else File.Move(temp, DesktopFile);
                return true;
            }
            catch (Exception)
            {
                try { File.Delete(temp); } catch (Exception) {}
                Log("Could not save desktop preferences.");
                return false;
            }
        }

        private bool IsWorkbench(string source)
        {
            Uri u;
            return Uri.TryCreate(source, UriKind.Absolute, out u) && u.Scheme == "http" &&
                u.Host == "127.0.0.1" && u.Port == port && u.UserInfo.Length == 0 &&
                (u.AbsolutePath == "/" || u.AbsolutePath == "/index.html");
        }

        private string DesktopResponse(bool ok)
        {
            return new JavaScriptSerializer().Serialize(new {
                type = "macs-desktop", remember = desktop.Remember, confirmClose = desktop.ConfirmClose,
                workspaceParent = desktop.WorkspaceParent ?? "", ok = ok
            });
        }

        private void ReportPreferences(bool ok)
        {
            if (IsDisposed || web.CoreWebView2 == null || !IsWorkbench(web.CoreWebView2.Source)) return;
            web.CoreWebView2.PostWebMessageAsJson(DesktopResponse(ok));
        }

        private void ChooseWorkspace()
        {
            try
            {
                if (IsDisposed || !IsWorkbench(web.CoreWebView2.Source)) return;
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = english ? "Choose a parent folder for future group chats. MACS creates a separate subfolder for each chat." :
                        "为今后的新群聊选择上级文件夹。MACS 会为每个群聊新建独立的子文件夹。";
                    if (!String.IsNullOrEmpty(desktop.WorkspaceParent)) dlg.SelectedPath = desktop.WorkspaceParent;
                    else dlg.SelectedPath = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
                    if (dlg.ShowDialog(this) != DialogResult.OK || IsDisposed || !IsWorkbench(web.CoreWebView2.Source)) return;
                    string parent = Path.GetFullPath(dlg.SelectedPath);
                    if (!Directory.Exists(parent)) { ReportPreferences(false); return; }
                    string previous = desktop.WorkspaceParent;
                    desktop.WorkspaceParent = parent;
                    bool ok = SaveDesktop();
                    if (!ok) desktop.WorkspaceParent = previous;
                    ReportPreferences(ok);
                }
            }
            catch (Exception) { ReportPreferences(false); }
            finally { pickingFolder = false; }
        }

        // Only the local workbench can send this small fixed set of preference changes.
        // A path is never taken from a message. The user selects it in the Windows dialog.
        private void DesktopMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!IsWorkbench(e.Source) || !IsWorkbench(web.CoreWebView2.Source)) return;
            string message;
            try { message = e.TryGetWebMessageAsString(); } catch (Exception) { return; }
            ApplyDesktopPreference(message);
        }

        private void ApplyDesktopPreference(string message)
        {
            bool remember = desktop.Remember, ask = desktop.ConfirmClose;
            string parent = desktop.WorkspaceParent;
            switch (message)
            {
                case "macs:get":
                    if (!pageReady) Log("workbench ready");
                    pageReady = true;
                    if (starting != null) starting.Visible = false;
                    ReportPreferences(true); return;
                case "macs:zh": case "macs:en": english = message == "macs:en"; return;
                case "macs:light": case "macs:dark":
                    desktop.Light = message == "macs:light"; ApplyCaption(); return;
                case "macs:remember": case "macs:forget": desktop.Remember = message == "macs:remember"; break;
                case "macs:ask": case "macs:exit": desktop.ConfirmClose = message == "macs:ask"; break;
                case "macs:workspace":
                    if (!pickingFolder) { pickingFolder = true; BeginInvoke(new Action(ChooseWorkspace)); }
                    return;
                case "macs:auto-workspace": desktop.WorkspaceParent = ""; break;
                default: return;
            }
            bool ok = SaveDesktop();
            if (!ok) { desktop.Remember = remember; desktop.ConfirmClose = ask; desktop.WorkspaceParent = parent; }
            ReportPreferences(ok);
        }

        public MainForm()
        {
            baseDir = AppDomain.CurrentDomain.BaseDirectory;
            Program.Boot("form created");
            appDir = Path.Combine(baseDir, "app");
            dataDir = Program.DataDir;
            port = 18910;
            // Keep WebView preferences on a stable origin while coexisting with the other local instances.
            while (port < 18930 && PortOpen()) port++;
            url = "http://127.0.0.1:" + port;
            nodeExe = Path.Combine(baseDir, "node", "node.exe");
            logFile = Path.Combine(dataDir, "logs", "app.log");

            Text = "MACS · 1.0.0";
            if (String.Equals(dataDir, Path.Combine(baseDir, "MACS-v1-Data"), StringComparison.OrdinalIgnoreCase))
                Text += "（数据保存在程序目录）";
            Width = 1280;
            Height = 860;
            MinimumSize = new Size(900, 600);
            StartPosition = FormStartPosition.CenterScreen;
            RestoreDesktop();
            BackColor = desktop.Light ? Color.FromArgb(246, 246, 246) : Color.FromArgb(28, 28, 28);
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) {}

            web = new WebView2();
            web.Dock = DockStyle.Fill;
            web.DefaultBackgroundColor = BackColor;
            Controls.Add(web);
            starting = new Label { Dock = DockStyle.Fill, Text = "MACS 正在启动…", TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = desktop.Light ? Color.FromArgb(72,72,72) : Color.FromArgb(202,202,202),
                Font = new Font("Microsoft YaHei UI", 10) };
            Controls.Add(starting);
            starting.BringToFront();

            Shown += OnShown;
            FormClosing += OnClosing;
        }

        private void Log(string msg)
        {
            try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + Environment.NewLine); } catch (Exception) {}
        }

        private void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (pageReady && e.CloseReason == CloseReason.UserClosing && desktop.ConfirmClose &&
                MessageBox.Show(this, english ? "Exit MACS? Running tasks will stop." : "退出 MACS？正在运行的任务会停止。",
                    "MACS", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.OK)
            { e.Cancel = true; return; }
            if (pageReady) SaveDesktop();
            Program.Boot("closing");
            StopServer();
        }

        private void StopServer()
        {
            if (server == null || server.HasExited) return;
            try
            {
                var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory,"taskkill.exe"), "/PID " + server.Id + " /T /F");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process.Start(psi);
            }
            catch (Exception) { try { server.Kill(); } catch (Exception) {} }
            server = null;
        }

        private bool PortOpen()
        {
            try
            {
                using (var c = new TcpClient())
                {
                    var ar = c.BeginConnect("127.0.0.1", port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(500)) return false;
                    c.EndConnect(ar);
                    return true;
                }
            }
            catch (Exception) { return false; }
        }

        private bool HttpOk()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(url + "/api/chats");
                req.Proxy = null;
                req.AllowAutoRedirect = false;
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode == 200;
                }
            }
            catch (Exception) { return false; }
        }

        private async void OnShown(object sender, EventArgs e)
        {
            try
            {
                Log("startup; base=" + baseDir + " port=" + port + " data=" + dataDir);
                if (PortOpen())
                {
                    MessageBox.Show(this, "未找到可用的本机端口。请稍后重试。", "MACS", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    Close();
                    return;
                }
                StartServer();
                waiting = Task.Run(() => WaitServer(40000));
                var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDir, "webview"), null);
                if (IsDisposed) return;
                await web.EnsureCoreWebView2Async(env);
                if (IsDisposed) return;
                web.CoreWebView2.Settings.IsPasswordAutosaveEnabled = false;
                web.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
                web.CoreWebView2.NewWindowRequested += (s, args) => { args.Handled = true; };
                web.CoreWebView2.NavigationStarting += (s, args) => {
                    if (args.Uri != "about:blank" && !IsWorkbench(args.Uri)) args.Cancel = true;
                    Log("navigation " + (args.Cancel ? "cancelled" : IsWorkbench(args.Uri) ? "workbench" : "loading"));
                };
                web.CoreWebView2.NavigationCompleted += (s, args) => Log("navigation " + args.IsSuccess + " " + args.WebErrorStatus);
                web.CoreWebView2.ProcessFailed += (s, args) => {
                    Log("WebView process failed: " + args.ProcessFailedKind + " " + args.Reason + " " + args.ExitCode);
                    if (!IsDisposed && (args.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                                        args.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited))
                        BeginInvoke(new Action(ShowRecovery));
                };
                web.CoreWebView2.WebMessageReceived += DesktopMessage;
                bool ok = await waiting;
                if (IsDisposed || recovering) return;
                if (!ok)
                {
                    MessageBox.Show(this, "后台服务没有启动成功。\n日志：" + logFile, "MACS 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    Close();
                    return;
                }
                Log("server ready");
                Log("webview opening " + url);
                web.CoreWebView2.Navigate(url + "/");
                await Task.Delay(25000);
                if (!IsDisposed && !pageReady && !recovering) ShowRecovery();
            }
            catch (Exception ex)
            {
                if (IsDisposed) return;
                if (waiting != null) {
                    Log("WebView initialization: " + ex.GetType().Name);
                    ShowRecovery();
                    return;
                }
                Log("startup error: " + ex.ToString());
                string hint = ex is WebView2RuntimeNotFoundException ?
                    "请安装 Microsoft Edge WebView2 运行时，然后重新打开 MACS。" :
                    "请确认已完整解压文件。\n" + ex.Message;
                MessageBox.Show(this, hint, "MACS 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
            }
        }

        private bool WaitServer(int timeoutMs)
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.ElapsedMilliseconds < timeoutMs)
            {
                var child = server;
                if (child == null || child.HasExited) return false;
                if (listening && HttpOk()) return true;
                Thread.Sleep(250);
            }
            return false;
        }

        // Keep the local server running only while this window is open. Never
        // open another application or send a URL outside the PC automatically.
        private async void ShowRecovery()
        {
            if (recovering || IsDisposed) return;
            recovering = true;
            bool ok = false;
            try { ok = waiting != null && await waiting; } catch (Exception) {}
            if (IsDisposed) return;
            try { Controls.Remove(web); web.Dispose(); } catch (Exception) {}
            starting.Visible = true;
            if (!ok || server == null || server.HasExited) {
                Log("startup error: backend unavailable");
                starting.Text = "后台服务未能启动。请退出后重试。\n\n日志位置：" + logFile;
                return;
            }
            starting.Text = "MACS 未能加载桌面界面\n\n请检查 Microsoft Edge WebView2 运行时，或在本机浏览器中继续。\n" +
                "浏览器模式下请保持这个窗口打开，关闭窗口会停止任务。\n\n" + url + "\n\n\n\n";
            var open = new Button { Text = "在本机浏览器中打开", Size = new Size(208,40),
                FlatStyle = FlatStyle.Flat, BackColor = BackColor, ForeColor = starting.ForeColor, Font = starting.Font };
            open.FlatAppearance.BorderColor = Color.FromArgb(120,120,120);
            EventHandler arrange = (s,e) => open.Location = new Point((ClientSize.Width-open.Width)/2,ClientSize.Height/2 + 62);
            Resize += arrange;
            arrange(this, EventArgs.Empty);
            open.Click += (s,e) => {
                try {
                    if (server == null || server.HasExited || !HttpOk()) throw new InvalidOperationException();
                    Process.Start(new ProcessStartInfo(url + "/") { UseShellExecute = true });
                } catch (Exception) {
                    MessageBox.Show(this, "未能打开浏览器，请确认本机服务仍在运行并手动打开 " + url, "MACS");
                }
            };
            Controls.Add(open);
            open.BringToFront();
            open.Focus();
            Log("browser fallback ready " + url);
        }

        private void StartServer()
        {
            Log("starting server: " + nodeExe);
            var psi = new ProcessStartInfo(nodeExe, "\"" + Path.Combine(appDir, "server.js") + "\"");
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = System.Text.Encoding.UTF8;
            psi.StandardErrorEncoding = System.Text.Encoding.UTF8;
            foreach (var key in new[] {"NODE_OPTIONS","NODE_PATH","DEEPSEEK_API_KEY","MINIMAX_API_KEY","MCODE_PROVIDER_API_KEY",
                "OPENAI_API_KEY","ANTHROPIC_API_KEY","MACS_GPT_API_KEY","MACS_INSTALL_DIAGNOSTICS"}) psi.EnvironmentVariables.Remove(key);
            psi.EnvironmentVariables["PORT"] = port.ToString();
            psi.EnvironmentVariables["MACS_DATA_DIR"] = dataDir;
            server = new Process();
            server.StartInfo = psi;
            server.OutputDataReceived += (s, a) => {
                if (a.Data == null) return;
                if (a.Data == "群聊已启动：" + url) listening = true;
                Log("[server] " + a.Data);
            };
            server.ErrorDataReceived += (s, a) => { if (a.Data != null) Log("[server:err] " + a.Data); };
            server.Start();
            server.BeginOutputReadLine();
            server.BeginErrorReadLine();
            Log("server pid " + server.Id);
        }
    }
}
