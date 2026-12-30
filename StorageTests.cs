using System;
using System.IO;
using MacsApp;

// Exercise the same path selection as the desktop host without launching the UI,
// accessing the current user's profiles, or changing folder permissions.
internal static class StorageTests
{
    static void Expect(bool ok, string what)
    {
        if (!ok) throw new Exception("Storage test failed: " + what);
        Console.WriteLine("PASS " + what);
    }

    static bool Fails(Action fn, string hint)
    {
        try { fn(); return false; }
        catch (IOException ex) { return ex.Message.Contains(hint) && !ex.Message.Contains("WebView2"); }
    }

    public static int Main()
    {
        string root = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "store-test-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(root)) throw new Exception("A fresh test location is required.");
        Directory.CreateDirectory(root);
        try {
            string local = Path.Combine(root, "Local");
            string home = Path.Combine(root, "User");
            string desktop = Path.Combine(home, "Desktop");
            string app = Path.Combine(desktop, "MACS文件") + "\\";
            string[] options = ProfileStorage.Candidates(null, local, home, desktop, app);
            Expect(options.Length == 3 && options[0] == Path.Combine(local, "MACS-Desktop-v1") &&
                   options[2] == Path.Combine(app, "MACS-v1-Data"), "private desktop candidate list");
            Expect(ProfileStorage.Candidates(null, local, home, desktop, Path.Combine(root,"Other")).Length == 2,
                   "no storage in shared program folders");
            Expect(ProfileStorage.Choose(options, ProfileStorage.CheckWritable) == options[0] &&
                   !Directory.Exists(options[1]) && Directory.GetFiles(options[0], "*", SearchOption.AllDirectories).Length == 0,
                   "normal first launch, no left-over probes");
            Expect(ProfileStorage.Choose(options, delegate(string p) {
                if (p == options[0]) throw new UnauthorizedAccessException();
                ProfileStorage.CheckWritable(p);
            }) == options[1], "access denied selects per-user storage");
            Expect(ProfileStorage.Choose(options, delegate(string p) {
                if (p != options[2]) throw new UnauthorizedAccessException();
                ProfileStorage.CheckWritable(p);
            }) == options[2], "two denied paths select personal desktop data folder");
            string history=Path.Combine(options[2], "chats.json");
            File.WriteAllText(history, "[]");
            Expect(ProfileStorage.Choose(options, ProfileStorage.CheckWritable) == options[2] &&
                   File.ReadAllText(history) == "[]", "reopening keeps last data even after primary becomes writable");
            int count=0;
            Expect(Fails(delegate {
                ProfileStorage.Choose(options, delegate(string p) { count++; throw new UnauthorizedAccessException(); });
            },options[2]) && count == 1 && File.ReadAllText(history) == "[]",
              "known inaccessible profile is preserved and reported");
            string explicitRoot = Path.Combine(root, "forced");
            string[] forced = ProfileStorage.Candidates(explicitRoot,local,home,desktop,app);
            Expect(forced.Length == 1 && ProfileStorage.Choose(forced,ProfileStorage.CheckWritable) == explicitRoot,
                   "explicit test profile never enters real profile");
            Expect(Fails(delegate {
                ProfileStorage.Choose(forced, delegate(string p) { throw new UnauthorizedAccessException(); });
            },explicitRoot) && Fails(delegate {
                ProfileStorage.Candidates("relative",local,home,desktop,app);
            },"MACS_V1_DATA_DIR"), "blocked or invalid test override cannot fall through");
            var broken = Path.Combine(root, "unusable");
            Directory.CreateDirectory(broken);
            File.WriteAllText(Path.Combine(broken, "webview"),"preserve");
            Expect(ProfileStorage.Choose(new[]{broken,explicitRoot},ProfileStorage.CheckWritable) == explicitRoot &&
                   File.ReadAllText(Path.Combine(broken,"webview")) == "preserve",
                   "unusable WebView storage found before loading browser");
            Expect(Fails(delegate {
                ProfileStorage.Choose(new[]{broken,explicitRoot},delegate(string p){throw new UnauthorizedAccessException();});
            },"无法创建可写的MACS 数据目录"), "path failures have their own message");
            return 0;
        } finally {
            // Delete only files we created in a unique empty test subtree.
            foreach(var file in new[]{Path.Combine(root,"User","Desktop","MACS文件","MACS-v1-Data","chats.json"),
                                      Path.Combine(root,"unusable","webview")}) File.Delete(file);
            RemoveEmpty(root);
        }
    }

    static void RemoveEmpty(string root)
    {
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0) throw new IOException("Unexpected link in test.");
        foreach (string dir in Directory.GetDirectories(root)) RemoveEmpty(dir);
        Directory.Delete(root, false);
    }
}
