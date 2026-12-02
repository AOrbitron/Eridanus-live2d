// 客户端本地屏幕感知采集器（供独立 .exe 连接远程 Eridanus :5007 时发送本机屏幕给副驾驶）
const { execFile } = require("child_process");
const { desktopCapturer, screen } = require("electron");

const IGNORED_PROCS = new Set([
  "searchhost.exe",
  "shellexperiencehost.exe",
  "startmenuexperiencehost.exe",
  "lockapp.exe",
  "applicationframehost.exe",
]);

const PS_ACTIVE_WINDOW = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinInfo {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$h = [WinInfo]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][WinInfo]::GetWindowText($h, $sb, $sb.Capacity)
[uint32]$pidOut = 0
[void][WinInfo]::GetWindowThreadProcessId($h, [ref]$pidOut)
$pname = ""
if ($pidOut -gt 0) {
  try { $pname = (Get-Process -Id $pidOut -ErrorAction Stop).ProcessName + ".exe" } catch {}
}
@{ title = $sb.ToString(); process = $pname } | ConvertTo-Json -Compress
`;

function getActiveWindowInfo() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({ title: "", process: "" });
      return;
    }
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_ACTIVE_WINDOW],
      { timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve({ title: "", process: "" });
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout).trim());
          resolve({
            title: String(parsed.title || "").trim(),
            process: String(parsed.process || "").trim(),
          });
        } catch (e) {
          resolve({ title: "", process: "" });
        }
      }
    );
  });
}

async function captureDesktopScreen(maxWidth = 1280, quality = 70) {
  const winInfo = await getActiveWindowInfo();
  let imageDataUrl = "";
  let captureError = "";
  try {
    const primary = screen.getPrimaryDisplay();
    const scale = primary.scaleFactor || 1;
    const rawW = Math.round((primary.size.width || 1280) * scale);
    const rawH = Math.round((primary.size.height || 720) * scale);
    const w = Math.min(maxWidth, Math.max(640, rawW));
    const h = Math.max(360, Math.round(w * (rawH / Math.max(1, rawW))));
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: w, height: h },
    });
    if (sources && sources.length) {
      const jpg = sources[0].thumbnail.toJPEG(quality);
      imageDataUrl = "data:image/jpeg;base64," + jpg.toString("base64");
    } else {
      captureError = "未获取到屏幕源";
    }
  } catch (err) {
    captureError = err && err.message ? err.message : String(err);
  }
  return {
    window_title: winInfo.title,
    process_name: winInfo.process,
    image_data_url: imageDataUrl,
    capture_error: captureError,
  };
}

class ProactiveThrottle {
  constructor() {
    this.lastSig = "";
    this.lastTs = 0;
  }

  async check(intervalSec = 45) {
    const win = await getActiveWindowInfo();
    const title = win.title || "";
    const proc = win.process || "";
    const procLower = proc.toLowerCase();
    const isSelf = procLower.includes("eridanus") || (procLower === "electron.exe" && title.toLowerCase().includes("eridanus"));
    const isSys = IGNORED_PROCS.has(procLower);
    const sig = `${proc}|${title}`;
    const now = Date.now();
    const minGapMs = Math.max(15000, Number(intervalSec || 45) * 1000);
    const changed = Boolean(title || proc) && !isSelf && !isSys && sig !== this.lastSig && (now - this.lastTs >= minGapMs);
    if (changed) {
      this.lastSig = sig;
      this.lastTs = now;
    }
    return {
      window_title: title,
      process_name: proc,
      is_self: isSelf,
      changed,
    };
  }
}

module.exports = { getActiveWindowInfo, captureDesktopScreen, ProactiveThrottle };
