using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class HarnessBridgeLauncher
{
    private const int QuickExitThresholdMilliseconds = 5000;
    private const int RetryDelayMilliseconds = 750;
    private const int CrashRestartDelayMilliseconds = 1200;
    private static readonly object LogLock = new object();
    private static string logPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "launcher.log");

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr hWnd, string text, string caption, uint type);

    private static int Main(string[] args)
    {
        logPath = ResolveLogPath();
        var baseDir = AppDomain.CurrentDomain.BaseDirectory;
        var selfPath = Process.GetCurrentProcess().MainModule.FileName;
        var candidates = new[]
        {
            Path.Combine(baseDir, "App", "HPort.exe"),
            Path.Combine(baseDir, "..", "App", "HPort.exe"),
            Path.Combine(baseDir, "release", "HPort-Portable-" + BuildVersion.Version + "-x64.exe"),
            Path.Combine(baseDir, "HPort-Portable-" + BuildVersion.Version + "-x64.exe"),
            Path.Combine(baseDir, "release", "HPort-Portable-App-" + BuildVersion.Version + "-x64.exe"),
            Path.Combine(baseDir, "HPort-Portable-App-" + BuildVersion.Version + "-x64.exe")
        };
        var appPath = Array.Find(candidates, candidate =>
            File.Exists(candidate) &&
            !string.Equals(Path.GetFullPath(candidate), Path.GetFullPath(selfPath), StringComparison.OrdinalIgnoreCase));
        if (appPath == null)
        {
            Log("launcher-start failed reason=app-not-found");
            return 2;
        }

        var startInfo = new ProcessStartInfo
        {
            FileName = appPath,
            WorkingDirectory = Path.GetDirectoryName(appPath),
            UseShellExecute = false,
            CreateNoWindow = true
        };
        startInfo.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        startInfo.Arguments = BuildArguments(args);

        Log("launcher-start version=" + BuildVersion.Version + " commit=" + BuildVersion.Commit +
            " channel=" + BuildVersion.Channel + " args=" + startInfo.Arguments);

        for (var attempt = 1; attempt <= 3; attempt++)
        {
            var stopwatch = Stopwatch.StartNew();
            Process child = null;
            try
            {
                Log("child-launch attempt=" + attempt);
                child = new Process { StartInfo = startInfo };
                if (!child.Start())
                {
                    Log("child-launch attempt=" + attempt + " failed reason=start-returned-false");
                    if (attempt == 1)
                    {
                        Thread.Sleep(RetryDelayMilliseconds);
                        continue;
                    }
                    return 1;
                }

                var childId = child.Id;
                Log("child-started attempt=" + attempt + " pid=" + childId);
                child.WaitForExit();
                var elapsedMilliseconds = stopwatch.ElapsedMilliseconds;
                var exitCode = child.ExitCode;
                Log("child-exited attempt=" + attempt + " pid=" + childId +
                    " exitCode=" + exitCode + " durationMs=" + elapsedMilliseconds);

                if (exitCode == 0)
                    return 0;

                if (attempt < 3)
                {
                    Log("crash-restart retry=" + attempt + " exitCode=" + exitCode +
                        " durationMs=" + elapsedMilliseconds);
                    Thread.Sleep(elapsedMilliseconds <= QuickExitThresholdMilliseconds
                        ? RetryDelayMilliseconds
                        : CrashRestartDelayMilliseconds);
                    continue;
                }

                Log("crash-restart exhausted exitCode=" + exitCode);
                ShowCrashMessage("HPort 异常退出，已尝试自动恢复。\r\n退出码：" + exitCode +
                                 "\r\n日志：" + logPath);
                return exitCode;
            }
            catch (Exception error)
            {
                stopwatch.Stop();
                Log("child-launch attempt=" + attempt + " exception=" + error);
                if (attempt == 1)
                {
                    Thread.Sleep(RetryDelayMilliseconds);
                    continue;
                }

                ShowCrashMessage("HPort 启动失败。\r\n" + error.Message +
                                 "\r\n日志：" + logPath);
                return 1;
            }
            finally
            {
                if (child != null)
                    child.Dispose();
            }
        }

        return 1;
    }

    private static string ResolveLogPath()
    {
        var dataRoot = Environment.GetEnvironmentVariable("HARNESSBRIDGE_DATA_DIR");
        if (string.IsNullOrWhiteSpace(dataRoot))
        {
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            dataRoot = Path.Combine(appData, "@harnessbridge", "desktop");
        }
        return Path.Combine(dataRoot, "harnessbridge", "logs", "launcher.log");
    }

    private static string BuildArguments(string[] args)
    {
        if (args == null || args.Length == 0)
            return string.Empty;

        var quoted = new string[args.Length];
        for (var index = 0; index < args.Length; index++)
            quoted[index] = "\"" + args[index].Replace("\"", "\\\"") + "\"";
        return string.Join(" ", quoted);
    }

    private static void Log(string message)
    {
        try
        {
            lock (LogLock)
            {
                var directory = Path.GetDirectoryName(logPath);
                if (!string.IsNullOrEmpty(directory))
                    Directory.CreateDirectory(directory);
                File.AppendAllText(logPath, "[" + DateTimeOffset.Now.ToString("O") + "] " + message + Environment.NewLine);
            }
        }
        catch
        {
            // The launcher must keep the child lifecycle even when logging is unavailable.
        }
    }

    private static void ShowCrashMessage(string message)
    {
        try
        {
            MessageBox(IntPtr.Zero, message, "HarnessBridge 启动守护", 0x00000010);
        }
        catch
        {
            // Logging already captures the failure for headless or restricted environments.
        }
    }
}
