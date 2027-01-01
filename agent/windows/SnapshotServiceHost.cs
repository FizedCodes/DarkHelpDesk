// Real Windows service host for the snapshot control agent.
// powershell.exe cannot be registered as a service binary (SCM would fail
// it with error 1053), so Install-SnapshotAgent.ps1 compiles this small
// ServiceBase host with the in-box .NET Framework csc.exe and registers
// the resulting .exe instead. The host only starts/stops the PowerShell
// control script; all capture logic stays in the scripts.
// Compatible with Windows 10 and Windows 11 (both ship .NET Framework 4.x
// and Windows PowerShell 5.1). Keep this C# 5-compatible for csc.exe.
using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;

public class DarkHelpDeskSnapshotService : ServiceBase
{
    private Process child;

    public DarkHelpDeskSnapshotService()
    {
        ServiceName = "DarkHelpDeskSnapshotAgent";
        CanStop = true;
        AutoLog = true;
    }

    protected override void OnStart(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(dir, "DarkHelpDesk.SnapshotService.ps1");
        string ps = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.System),
            "WindowsPowerShell\\v1.0\\powershell.exe");
        child = new Process();
        child.StartInfo = new ProcessStartInfo(
            ps,
            "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\"")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = dir
        };
        child.Start();
    }

    protected override void OnStop()
    {
        try
        {
            if (child != null && !child.HasExited)
            {
                KillTree(child.Id);
                child.WaitForExit(5000);
            }
        }
        catch
        {
            // Best effort: SCM is stopping the service either way.
        }
    }

    private static void KillTree(int pid)
    {
        try
        {
            Process killer = Process.Start(new ProcessStartInfo("taskkill.exe", "/PID " + pid + " /T /F")
            {
                UseShellExecute = false,
                CreateNoWindow = true
            });
            if (killer != null) killer.WaitForExit(5000);
        }
        catch
        {
            // The child may already be gone.
        }
    }

    public static void Main()
    {
        ServiceBase.Run(new DarkHelpDeskSnapshotService());
    }
}
