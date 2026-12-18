import { execSync } from 'child_process';
import { platform } from 'os';

/** The Windows page file in bytes: the larger of the file on disk and the counter
 *  Windows reports. The counter lags the file while it grows (12.8 GB shown,
 *  17.4 GB on disk), and Node's statSync on pagefile.sys throws EPERM, so the
 *  reading has to come from PowerShell. `exec` routes through cmd.exe, so the
 *  expression is wrapped in `powershell -NoProfile -Command "..."` like
 *  FREE_SPACE_CMD. A missing file or counter counts as 0; both missing print 0. */
export const PAGE_FILE_CMD = `powershell -NoProfile -Command "$f=(Get-ChildItem C:\\ -Force -Filter pagefile.sys -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum; $u=(Get-CimInstance Win32_PageFileUsage | Measure-Object AllocatedBaseSize -Sum).Sum; $a=[int64]($u*1MB); $b=[int64]$f; if($a -gt $b){$a}else{$b}"`;

/** Strict digits are bytes; empty, non-digits or 0 mean unknown (null), never "no page file". */
export function parsePageFileBytes(stdout: string): number | null {
  const s = String(stdout).trim();
  if (!/^\d+$/.test(s)) return null;
  const bytes = Number(s);
  return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
}

/** The page-file size in GiB for the disk page, or null when it cannot be known. Test seam:
 *  PA_FLOW_PAGE_FILE_GB (a number => that value; "none" => null). Without it: null when
 *  PA_FLOW_DISK_FREE_GB is set (a faked disk never spawns a real shell) and null off
 *  Windows; otherwise one PowerShell read, and any failure => null. Never throws. */
export function readPageFileGbSync(): number | null {
  const seam = process.env.PA_FLOW_PAGE_FILE_GB;
  if (seam !== undefined && seam.trim() !== '') {
    const s = seam.trim();
    if (s.toLowerCase() === 'none') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (process.env.PA_FLOW_DISK_FREE_GB !== undefined) return null;
  if (platform() !== 'win32') return null;
  try {
    const out = execSync(PAGE_FILE_CMD, {
      windowsHide: true,
      timeout: 15_000,
      killSignal: 'SIGKILL' as NodeJS.Signals,
      encoding: 'utf8',
    });
    const bytes = parsePageFileBytes(out);
    return bytes === null ? null : bytes / 2 ** 30;
  } catch {
    return null;
  }
}
