<#
.SYNOPSIS
    Invoke Antigravity CLI (agy) via LordOfAgent unified execution planning, task tracking,
    single-writer protection, gated home isolation, and Claude ban enforcement.
.DESCRIPTION
    Runtime-owned delegation wrapper compatible with Windows PowerShell 5.1.
    Delegates configuration, model resolution, permissions, prompt directives, and gated
    isolation planning to 'hub exec plan --json' (failing closed if planning fails or refuses).
    Never performs junction/login-copy/prune side effects unless plan.isolation.enabled is true.
#>
[CmdletBinding(DefaultParameterSetName = 'Inline')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Inline')]
    [Alias('Prompt')]
    [string] $Task,

    [Parameter(Mandatory = $true, ParameterSetName = 'File')]
    [string] $TaskFile,

    [Alias('WorkDir')]
    [string] $WorkingDirectory = (Get-Location).Path,

    [string] $Model,

    [ValidateSet('worker', 'commander', 'reviewer')]
    [string] $Role = 'worker',

    [switch] $ReadOnly,

    [string] $ResumeSessionId,

    [string] $AgyHome,

    [ValidateRange(30, 86400)]
    [int] $TimeoutSeconds = 43200,

    [switch] $DryRun,

    [string] $LogPath,

    [string] $ResultPath,

    [string] $ConfigDir
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8NoBom

$win32TypeSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace LordOfAgent {
    public static class DelegateWin32 {
        private const uint TH32CS_SNAPPROCESS = 0x00000002;
        private const uint FILE_SHARE_READ = 0x00000001;
        private const uint FILE_SHARE_WRITE = 0x00000002;
        private const uint FILE_SHARE_DELETE = 0x00000004;
        private const uint OPEN_EXISTING = 3;
        private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
        private static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct PROCESSENTRY32 {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            IntPtr lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(
            IntPtr hFile,
            StringBuilder lpszFilePath,
            uint cchFilePath,
            uint dwFlags);

        public static int[] GetAncestorPids(int startPid) {
            if (startPid <= 0) return new int[0];
            IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == INVALID_HANDLE_VALUE) {
                return new int[0];
            }
            var ppidMap = new Dictionary<int, int>();
            try {
                var pe = new PROCESSENTRY32();
                pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if (Process32FirstW(snap, ref pe)) {
                    do {
                        ppidMap[(int)pe.th32ProcessID] = (int)pe.th32ParentProcessID;
                    } while (Process32NextW(snap, ref pe));
                }
            } finally {
                CloseHandle(snap);
            }
            if (!ppidMap.ContainsKey(startPid)) {
                return new int[0];
            }
            var chain = new List<int>();
            var seen = new HashSet<int>();
            int cur = startPid;
            while (cur > 0 && !seen.Contains(cur)) {
                seen.Add(cur);
                chain.Add(cur);
                int nxt;
                if (!ppidMap.TryGetValue(cur, out nxt) || nxt <= 0 || nxt == cur || !ppidMap.ContainsKey(nxt)) {
                    break;
                }
                cur = nxt;
            }
            return chain.ToArray();
        }

        public static string GetFinalPath(string path) {
            if (string.IsNullOrEmpty(path)) return null;
            IntPtr h = CreateFileW(
                path,
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                IntPtr.Zero,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                IntPtr.Zero);
            if (h == IntPtr.Zero || h == INVALID_HANDLE_VALUE) {
                return null;
            }
            try {
                var sb = new StringBuilder(1024);
                uint len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
                if (len == 0) return null;
                if (len >= sb.Capacity) {
                    sb.EnsureCapacity((int)len + 1);
                    len = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
                    if (len == 0) return null;
                }
                string result = sb.ToString();
                if (result.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
                    return @"\\" + result.Substring(8);
                }
                if (result.StartsWith(@"\\?\", StringComparison.OrdinalIgnoreCase)) {
                    return result.Substring(4);
                }
                return result;
            } finally {
                CloseHandle(h);
            }
        }
    }
}
'@

function Ensure-DelegateWin32 {
    if (-not ('LordOfAgent.DelegateWin32' -as [type])) {
        try {
            Add-Type -TypeDefinition $win32TypeSource -Language CSharp -ErrorAction Stop | Out-Null
        } catch {
            # Non-fatal fallback
        }
    }
}

function Resolve-CallerPath {
    param([Parameter(Mandatory = $true)][string] $PathValue)
    $clean = $PathValue.Trim()
    if ([System.IO.Path]::IsPathRooted($clean)) {
        $full = [System.IO.Path]::GetFullPath($clean)
    } else {
        $full = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $clean))
    }
    if ($full.Length -gt 3) {
        return $full.TrimEnd('\', '/')
    }
    return $full
}

function Test-IsClaudePathString {
    param([string] $Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $false }
    $trimmed = $Candidate.Trim().Trim('"')
    if ($trimmed -match '(?i)(^|[\\/])claude(\.(exe|cmd|bat|ps1))?$') { return $true }
    if ($trimmed -match '(?i)\.claude-native-home') { return $true }
    return $false
}

function Assert-NotClaudeExecutable {
    param([string] $ExecutablePath)
    if ([string]::IsNullOrWhiteSpace($ExecutablePath)) { return }
    if (Test-IsClaudePathString -Candidate $ExecutablePath) {
        throw "Executable '$ExecutablePath' is forbidden: delegated wrappers may not launch Claude Code."
    }
    $candidates = [System.Collections.Generic.List[string]]::new()
    $candidates.Add($ExecutablePath)
    try {
        $item = Get-Item -LiteralPath $ExecutablePath -Force -ErrorAction SilentlyContinue
        if ($item -and $item.PSObject.Properties['Target'] -and $item.Target) {
            foreach ($t in @($item.Target)) {
                if ($t) { $candidates.Add([string]$t) }
            }
        }
        $curDir = Split-Path -Parent $ExecutablePath
        while (-not [string]::IsNullOrWhiteSpace($curDir)) {
            $dItem = Get-Item -LiteralPath $curDir -Force -ErrorAction SilentlyContinue
            if ($dItem -and $dItem.PSObject.Properties['Target'] -and $dItem.Target) {
                foreach ($dt in @($dItem.Target)) {
                    if ($dt) { $candidates.Add([string]$dt) }
                }
            }
            $parent = Split-Path -Parent $curDir
            if ($parent -eq $curDir) { break }
            $curDir = $parent
        }
    } catch { }
    if (Test-Path -LiteralPath $ExecutablePath) {
        Ensure-DelegateWin32
        if ('LordOfAgent.DelegateWin32' -as [type]) {
            try {
                $finalPath = [LordOfAgent.DelegateWin32]::GetFinalPath($ExecutablePath)
                if ($finalPath) { $candidates.Add($finalPath) }
            } catch { }
        }
    }
    foreach ($c in $candidates) {
        if (Test-IsClaudePathString -Candidate $c) {
            throw "Executable '$ExecutablePath' resolves to forbidden Claude target '$c'."
        }
    }
}

function Resolve-EffectiveConfigDir {
    param([string] $ExplicitConfigDir)
    if (-not [string]::IsNullOrWhiteSpace($ExplicitConfigDir)) {
        return Resolve-CallerPath -PathValue $ExplicitConfigDir
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_CONFIG_DIR)) {
        return Resolve-CallerPath -PathValue $env:LORDOFAGENT_CONFIG_DIR
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        return Join-Path (Join-Path $env:LOCALAPPDATA.Trim() 'LordOfAgent') 'config'
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        return Join-Path $env:USERPROFILE.Trim() '.config\lordofagent'
    }
    return $null
}

function Resolve-HubPython {
    param([string] $ExplicitConfigDir)
    if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_PYTHON)) {
        $envPy = $env:LORDOFAGENT_PYTHON.Trim()
        Assert-NotClaudeExecutable -ExecutablePath $envPy
        if (-not (Test-Path -LiteralPath $envPy -PathType Leaf)) {
            throw "LORDOFAGENT_PYTHON does not exist: $envPy"
        }
        return $envPy
    }

    $cfgDir = Resolve-EffectiveConfigDir -ExplicitConfigDir $ExplicitConfigDir
    if ($cfgDir) {
        $profilePath = Join-Path $cfgDir 'profile.json'
        if (Test-Path -LiteralPath $profilePath -PathType Leaf) {
            try {
                $prof = Get-Content -LiteralPath $profilePath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($prof -and $prof.paths -and $prof.paths.python) {
                    $cfgPy = [string]$prof.paths.python
                    if (-not [string]::IsNullOrWhiteSpace($cfgPy)) {
                        $cfgPyTrim = $cfgPy.Trim()
                        Assert-NotClaudeExecutable -ExecutablePath $cfgPyTrim
                        if (Test-Path -LiteralPath $cfgPyTrim -PathType Leaf) {
                            return $cfgPyTrim
                        }
                    }
                }
            } catch {
                if ($_.Exception.Message -match 'forbidden') { throw }
            }
        }
    }

    $pyCmd = Get-Command py -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pyCmd -and $pyCmd.Source -and -not (Test-IsClaudePathString -Candidate $pyCmd.Source)) {
        try {
            $pyResolved = & $pyCmd.Source -3 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace([string]$pyResolved)) {
                $pyTrim = ([string]$pyResolved).Trim()
                Assert-NotClaudeExecutable -ExecutablePath $pyTrim
                if (Test-Path -LiteralPath $pyTrim -PathType Leaf) {
                    return $pyTrim
                }
            }
        } catch {
            if ($_.Exception.Message -match 'forbidden') { throw }
        }
    }

    foreach ($cmd in @(Get-Command python -All -ErrorAction SilentlyContinue)) {
        if (-not $cmd -or -not $cmd.Source) { continue }
        $src = $cmd.Source
        if ($src -match '(?i)\\Microsoft\\WindowsApps\\python(\d+(\.\d+)?)?\.exe$') { continue }
        if (Test-IsClaudePathString -Candidate $src) { continue }
        if (Test-Path -LiteralPath $src -PathType Leaf) {
            try {
                $null = & $src -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0) {
                    Assert-NotClaudeExecutable -ExecutablePath $src
                    return $src
                }
            } catch {
                if ($_.Exception.Message -match 'forbidden') { throw }
            }
        }
    }
    return $null
}

function Resolve-StableRuntimeHubPath {
    param([string] $Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return $null }
    $clean = $Candidate.Trim()
    if ($clean -match '(?i)^(.+)[\\/]versions[\\/][^\\/]+(?:[\\/].*)?$') {
        $rtRoot = $Matches[1]
        $stable = Join-Path (Join-Path $rtRoot 'core') 'hub.py'
        if (Test-Path -LiteralPath $stable -PathType Leaf) {
            return $stable
        }
    }
    return $null
}

function Resolve-HubPyPath {
    if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_RUNTIME_DIR)) {
        $rt = Join-Path (Join-Path $env:LORDOFAGENT_RUNTIME_DIR.Trim() 'core') 'hub.py'
        if (Test-Path -LiteralPath $rt -PathType Leaf) {
            return $rt
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_CORE_HUB_PATH)) {
        $explicit = $env:LORDOFAGENT_CORE_HUB_PATH.Trim()
        $stableExp = Resolve-StableRuntimeHubPath -Candidate $explicit
        if ($stableExp) { return $stableExp }
        if (Test-Path -LiteralPath $explicit -PathType Leaf) {
            return $explicit
        }
    }
    $stableSelf = Resolve-StableRuntimeHubPath -Candidate $PSScriptRoot
    if ($stableSelf) {
        return $stableSelf
    }
    $siblingRoot = Split-Path -Parent $PSScriptRoot
    if (-not [string]::IsNullOrWhiteSpace($siblingRoot)) {
        $sibHub = Join-Path (Join-Path $siblingRoot 'core') 'hub.py'
        if (Test-Path -LiteralPath $sibHub -PathType Leaf) {
            return $sibHub
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $live = Join-Path (Join-Path (Join-Path $env:LOCALAPPDATA.Trim() 'LordOfAgent') 'runtime') 'core\hub.py'
        if (Test-Path -LiteralPath $live -PathType Leaf) {
            return $live
        }
    }
    return $null
}

function Format-Win32Arg {
    param([AllowEmptyString()][string] $Arg)
    if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $sb = [System.Text.StringBuilder]::new()
    $null = $sb.Append('"')
    $backslashes = 0
    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq '\') {
            $backslashes++
        } elseif ($ch -eq '"') {
            $null = $sb.Append('\', $backslashes * 2 + 1)
            $null = $sb.Append('"')
            $backslashes = 0
        } else {
            if ($backslashes -gt 0) {
                $null = $sb.Append('\', $backslashes)
                $backslashes = 0
            }
            $null = $sb.Append($ch)
        }
    }
    if ($backslashes -gt 0) {
        $null = $sb.Append('\', $backslashes * 2)
    }
    $null = $sb.Append('"')
    return $sb.ToString()
}

function Invoke-HubCommand {
    param(
        [string] $PythonExe,
        [string] $HubPyPath,
        [string[]] $HubArgs,
        [int] $TimeoutMs = 15000
    )
    $effHubPath = $HubPyPath
    $stableRedirect = Resolve-StableRuntimeHubPath -Candidate $effHubPath
    if ($stableRedirect) {
        $effHubPath = $stableRedirect
    } elseif ([string]::IsNullOrWhiteSpace($effHubPath) -or -not (Test-Path -LiteralPath $effHubPath -PathType Leaf)) {
        $reResolved = Resolve-HubPyPath
        if ($reResolved) { $effHubPath = $reResolved }
    }
    $allArgs = [System.Collections.Generic.List[string]]::new()
    $allArgs.Add('-S')
    $allArgs.Add($effHubPath)
    foreach ($a in $HubArgs) { $allArgs.Add($a) }

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $PythonExe
    $psi.Arguments = (($allArgs | ForEach-Object { Format-Win32Arg -Arg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.EnvironmentVariables['PYTHONUTF8'] = '1'
    $psi.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    try {
        if (-not $proc.Start()) {
            return @{ Ok = $false; ExitCode = -1; Stdout = ''; Stderr = 'Failed to start hub python process'; Json = $null }
        }
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutMs)) {
            try { $proc.Kill() } catch { }
            return @{ Ok = $false; ExitCode = -1; Stdout = ''; Stderr = "Hub command timed out after ${TimeoutMs}ms"; Json = $null }
        }
        $proc.WaitForExit()
        $stdoutText = $outTask.GetAwaiter().GetResult()
        $stderrText = $errTask.GetAwaiter().GetResult()
        $exitCode = $proc.ExitCode
        $parsed = $null
        if (-not [string]::IsNullOrWhiteSpace($stdoutText)) {
            try {
                $parsed = $stdoutText.Trim() | ConvertFrom-Json
            } catch {
                $parsed = $null
            }
        }
        return @{
            Ok       = ($exitCode -eq 0)
            ExitCode = $exitCode
            Stdout   = $stdoutText
            Stderr   = $stderrText
            Json     = $parsed
        }
    } catch {
        return @{
            Ok       = $false
            ExitCode = -1
            Stdout   = ''
            Stderr   = $_.Exception.Message
            Json     = $null
        }
    } finally {
        $proc.Dispose()
    }
}

function Get-BriefCliArg {
    param([string] $Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return 'task' }
    foreach ($rawLine in ($Text -split "`r?`n")) {
        $collapsed = ($rawLine -replace '\s+', ' ').Trim()
        if ($collapsed) {
            if ($collapsed.Length -gt 240) {
                $collapsed = $collapsed.Substring(0, 240).TrimEnd()
            }
            if ($collapsed.StartsWith('-')) {
                $collapsed = ' ' + $collapsed
            }
            return $collapsed
        }
    }
    return 'task'
}

function Get-AncestorPidCsv {
    param([int] $StartPid)
    Ensure-DelegateWin32
    if ('LordOfAgent.DelegateWin32' -as [type]) {
        try {
            $chain = [LordOfAgent.DelegateWin32]::GetAncestorPids($StartPid)
            if ($chain -and $chain.Count -gt 0) {
                return ($chain -join ',')
            }
        } catch { }
    }
    return $null
}

function Truncate-FinalMessage {
    param(
        [AllowNull()][string] $Text,
        [string] $ResultFilePath,
        [int] $MaxChars = 4000
    )
    if ($null -eq $Text) {
        return @{ Text = $null; Truncated = $false }
    }
    if ($Text.Length -le $MaxChars) {
        return @{ Text = $Text; Truncated = $false }
    }
    $marker = "`n`n...[truncated; full output saved to $ResultFilePath]"
    if ($marker.Length -ge $MaxChars) {
        return @{ Text = $marker.Substring(0, $MaxChars); Truncated = $true }
    }
    $prefixLen = [Math]::Max(0, $MaxChars - $marker.Length)
    return @{
        Text      = ($Text.Substring(0, $prefixLen) + $marker)
        Truncated = $true
    }
}

function Restore-ProcessEnvVar {
    param(
        [string] $Name,
        [AllowNull()][string] $OriginalValue
    )
    [System.Environment]::SetEnvironmentVariable($Name, $OriginalValue, 'Process')
}

function Test-PermissionDeniedOutput {
    param(
        [string] $ErrorText,
        [string] $ResponseText,
        [string] $JoinedOutput
    )
    $pattern = '(?i)(tool_permission_denied|permission_denied|denied_by_policy|permission\s+denied|requires\s+(user\s+)?approval|not\s+permitted\s+in\s+(plan|normal)\s+mode|EACCES|"(permission|status)"\s*:\s*"(denied|rejected)")'
    foreach ($cand in @($ErrorText, $ResponseText, $JoinedOutput)) {
        if (-not [string]::IsNullOrWhiteSpace($cand) -and $cand -match $pattern) {
            return $Matches[0]
        }
    }
    return $null
}

$resolvedWorkingDirectory = (Resolve-Path -LiteralPath $WorkingDirectory -ErrorAction Stop).Path

if ($PSCmdlet.ParameterSetName -eq 'File') {
    $resolvedTaskFile = (Resolve-Path -LiteralPath $TaskFile -ErrorAction Stop).Path
    $taskContent = [System.IO.File]::ReadAllText($resolvedTaskFile, [System.Text.Encoding]::UTF8)
    if ([string]::IsNullOrWhiteSpace($taskContent)) {
        throw "TaskFile is empty: $resolvedTaskFile"
    }
    $promptBody = "Read and execute the full brief in `"$resolvedTaskFile`". Follow every requirement and standing rule in that file."
} else {
    if ([string]::IsNullOrWhiteSpace($Task)) {
        throw 'Task content must be non-empty.'
    }
    $promptBody = $Task.Trim()
}

$isResume = -not [string]::IsNullOrWhiteSpace($ResumeSessionId)
$mode = if ($isResume) { 'resume' } else { 'new' }

$pythonExe = Resolve-HubPython -ExplicitConfigDir $ConfigDir
$hubPath = Resolve-HubPyPath
if (-not $pythonExe -or -not $hubPath) {
    throw "Cannot resolve LordOfAgent core (python=$pythonExe, hubPath=$hubPath); refusing to run without execution plan."
}

$stateDirArgs = @()
if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_STATE_DIR)) {
    $stateDirArgs = @('--state-dir', $env:LORDOFAGENT_STATE_DIR.Trim())
}
$configDirArgs = @()
if (-not [string]::IsNullOrWhiteSpace($ConfigDir)) {
    $configDirArgs = @('--config-dir', (Resolve-CallerPath -PathValue $ConfigDir))
}

$planArgs = [System.Collections.Generic.List[string]]::new()
$planArgs.Add('exec')
$planArgs.Add('plan')
$planArgs.Add('--json')
foreach ($sa in $stateDirArgs) { $planArgs.Add($sa) }
foreach ($ca in $configDirArgs) { $planArgs.Add($ca) }
$planArgs.Add('--cli')
$planArgs.Add('agy')
$planArgs.Add('--role')
$planArgs.Add($Role)
$planArgs.Add('--mode')
$planArgs.Add($mode)
$planArgs.Add('--cwd')
$planArgs.Add($resolvedWorkingDirectory)
if (-not [string]::IsNullOrWhiteSpace($Model)) {
    $planArgs.Add("--model=$($Model.Trim())")
}
if ($ReadOnly.IsPresent) {
    $planArgs.Add('--read-only')
}
if (-not [string]::IsNullOrWhiteSpace($AgyHome)) {
    $planArgs.Add('--agy-home')
    $planArgs.Add($AgyHome.Trim())
}
if ($isResume) {
    $planArgs.Add('--resume-sid')
    $planArgs.Add($ResumeSessionId.Trim())
}
$planArgs.Add('--timeout')
$planArgs.Add($TimeoutSeconds.ToString())
if (-not [string]::IsNullOrWhiteSpace($LogPath)) {
    $planArgs.Add('--log-path')
    $planArgs.Add($LogPath.Trim())
}
if (-not [string]::IsNullOrWhiteSpace($ResultPath)) {
    $planArgs.Add('--result-path')
    $planArgs.Add($ResultPath.Trim())
}
if ($PSCmdlet.ParameterSetName -eq 'File') {
    $planArgs.Add("--task-file=$resolvedTaskFile")
} else {
    $planArgs.Add("--task-text=$Task")
}

$planRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($planArgs)
if (-not $planRes.Ok -or $null -eq $planRes.Json -or $planRes.Json.ok -ne $true) {
    $errCode = if ($planRes.Json -and $planRes.Json.error) { [string]$planRes.Json.error } else { $null }
    $errMsg = if ($planRes.Json -and $planRes.Json.message) {
        [string]$planRes.Json.message
    } elseif (-not [string]::IsNullOrWhiteSpace($planRes.Stderr)) {
        $planRes.Stderr.Trim()
    } elseif (-not [string]::IsNullOrWhiteSpace($planRes.Stdout)) {
        $planRes.Stdout.Trim()
    } else {
        "hub exec plan failed with exit code $($planRes.ExitCode)"
    }
    if ($errCode) {
        throw "[$errCode] $errMsg"
    }
    throw $errMsg
}

$plan = $planRes.Json
$allowHandover = if ($null -ne $plan.allowHandover) { [bool]$plan.allowHandover } else { $true }
$agyExe = if ($plan.executable) { [string]$plan.executable } else { $null }
$effectiveModel = if ($null -ne $plan.model -and -not [string]::IsNullOrWhiteSpace([string]$plan.model)) { [string]$plan.model } else { $null }
$effectiveTargetNickname = if ($plan.target -and $null -ne $plan.target.nickname -and -not [string]::IsNullOrWhiteSpace([string]$plan.target.nickname)) { [string]$plan.target.nickname } else { $null }
$effectiveReadOnly = [bool]$plan.readOnly
$effectiveRole = if ($null -ne $plan.role -and -not [string]::IsNullOrWhiteSpace([string]$plan.role)) { [string]$plan.role } else { $Role }
$effectiveAgyHome = [string]$plan.cliHome
$effectiveLogPath = [string]$plan.logPath
$effectiveResultPath = [string]$plan.resultPath
$agyArgs = @($plan.arguments)
$strippedEnvVars = @('CLI_HUB_TERM_ID', 'CLI_HUB_REOPEN_ID', 'LORDOFAGENT_TERM_ID', 'LORDOFAGENT_UI_AUTH_URL', 'LORDOFAGENT_UI_AUTH_TOKEN')
$strippedPathDirs = @($plan.strippedPathDirs)
$cleanChildPath = [string]$plan.cleanPath
$modeLabel = if ($null -ne $plan.modeLabel -and -not [string]::IsNullOrWhiteSpace([string]$plan.modeLabel)) { [string]$plan.modeLabel } else { $null }
$iso = $plan.isolation
$realHome = if ($iso -and $iso.realHome) { [string]$iso.realHome } else { $null }
$isSameAsReal = ($null -ne $realHome) -and [string]::Equals($effectiveAgyHome, $realHome, [System.StringComparison]::OrdinalIgnoreCase)
$allowAutoAgyProbes = if ($plan.privacy -and $null -ne $plan.privacy.autoAgyUsageProbes) {
    [bool]$plan.privacy.autoAgyUsageProbes
} else {
    $false
}
if ($iso -and $iso.enabled -eq $true -and $iso.valid -eq $false) {
    $isoErr = if ($iso.error) { [string]$iso.error } else { 'agy_isolation_unavailable' }
    $isoMsg = if ($iso.message) { [string]$iso.message } else { 'agy isolation configuration is invalid.' }
    $isoHint = if ($iso.fixHint) { " Hint: $($iso.fixHint)" } else { '' }
    throw "[$isoErr] $isoMsg$isoHint"
}

if ($agyExe) {
    Assert-NotClaudeExecutable -ExecutablePath $agyExe
}

if ($DryRun) {
    $dryObj = [ordered]@{
        engine           = 'agy'
        executable       = $agyExe
        model            = $effectiveModel
        role             = $effectiveRole
        readOnly         = $effectiveReadOnly
        mode             = $mode
        workingDirectory = $resolvedWorkingDirectory
        agyHome          = $effectiveAgyHome
        cliHome          = $effectiveAgyHome
        resumeSessionId  = if ($isResume) { $ResumeSessionId.Trim() } else { $null }
        timeoutSeconds   = $TimeoutSeconds
        claudeBanChecked = $true
        strippedEnvVars  = $strippedEnvVars
        strippedPathDirs = $strippedPathDirs
        hubPath          = $hubPath
        logPath          = $effectiveLogPath
        resultPath       = $effectiveResultPath
        arguments        = $agyArgs
    }
    Write-Output ($dryObj | ConvertTo-Json -Depth 10)
    exit 0
}

if (-not $agyExe) {
    throw 'Unable to locate agy executable (checked LORDOFAGENT_AGY_EXE, profile paths.agy, and PATH).'
}
if (-not (Test-Path -LiteralPath $agyExe -PathType Leaf)) {
    throw "Configured agy executable does not exist: $agyExe"
}

$parentTermId = $env:CLI_HUB_TERM_ID
$parentReopenId = $env:CLI_HUB_REOPEN_ID
$parentLofaTermId = $env:LORDOFAGENT_TERM_ID
$parentTaskId = $env:LORDOFAGENT_TASK_ID
$origPresetTaskId = $env:LORDOFAGENT_PRESET_TASK_ID
$origUiAuthUrl = $env:LORDOFAGENT_UI_AUTH_URL
$origUiAuthToken = $env:LORDOFAGENT_UI_AUTH_TOKEN
$origWrapperToken = $env:LORDOFAGENT_WRAPPER_TOKEN
$origExecGen = $env:LORDOFAGENT_EXECUTION_GENERATION
$presetTaskId = if (-not [string]::IsNullOrWhiteSpace($origPresetTaskId)) { $origPresetTaskId.Trim() } else { $null }
$effectiveWrapperToken = if (-not [string]::IsNullOrWhiteSpace($origWrapperToken)) { $origWrapperToken.Trim() } else { $null }
$effectiveExecGen = if (-not [string]::IsNullOrWhiteSpace($origExecGen)) { $origExecGen.Trim() } else { $null }
$origPath = $env:PATH
$ancestorCsv = Get-AncestorPidCsv -StartPid $PID

Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_URL' -OriginalValue $null
Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_TOKEN' -OriginalValue $null

$hubWarned = $false
function Emit-HubWarningOnce {
    param([string] $Message)
    if (-not $script:hubWarned) {
        $script:hubWarned = $true
        [Console]::Error.WriteLine("[delegate-wrapper] warning: $Message")
    }
}

if ($isResume) {
    $wcArgs = [System.Collections.Generic.List[string]]::new()
    $wcArgs.Add('task')
    $wcArgs.Add('writer-check')
    $wcArgs.Add('--json')
    foreach ($sa in $stateDirArgs) { $wcArgs.Add($sa) }
    foreach ($ca in $configDirArgs) { $wcArgs.Add($ca) }
    $wcArgs.Add('--cli')
    $wcArgs.Add('agy')
    $wcArgs.Add('--native-session-id')
    $wcArgs.Add($ResumeSessionId.Trim())
    $wcArgs.Add('--cli-home')
    $wcArgs.Add($effectiveAgyHome)
    if ($presetTaskId) {
        $wcArgs.Add('--exclude-task-id')
        $wcArgs.Add($presetTaskId)
    }

    $wcRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($wcArgs)
    if ($wcRes.ExitCode -ne 0 -and $wcRes.ExitCode -ne 3) {
        $detail = if ($wcRes.Stderr) { $wcRes.Stderr.Trim() } elseif ($wcRes.Stdout) { $wcRes.Stdout.Trim() } else { "exit code $($wcRes.ExitCode)" }
        throw "[writer_check_failed] hub task writer-check failed ($detail); refusing fail-open resume."
    }
    if ($null -eq $wcRes.Json) {
        throw "[writer_check_failed] hub task writer-check returned no JSON; refusing fail-open resume."
    }
    $isBlocked = ($wcRes.ExitCode -eq 3) -or ($wcRes.Json -and $wcRes.Json.blocked -eq $true)
    $handoverReason = $null
    if ($isBlocked -and $wcRes.Json -and $wcRes.Json.writerType -eq 'terminal') {
        if (-not $allowHandover) {
            $handoverReason = 'handover disallowed by policy (autoHandover=false)'
        } else {
            $hoArgs = [System.Collections.Generic.List[string]]::new()
            foreach ($a in @($wcArgs)) { $hoArgs.Add($a) }
            $hoArgs[1] = 'request-handover'
            $hoArgs.Add('--requester')
            $hoArgs.Add('delegate-wrapper')
            $hoRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($hoArgs)
            if ($hoRes.Json -and $hoRes.Json.requested -eq $true) {
                $deadline = (Get-Date).AddSeconds(30)
                while ($isBlocked -and (Get-Date) -lt $deadline) {
                    Start-Sleep -Milliseconds 1000
                    $wcRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($wcArgs)
                    if ($wcRes.ExitCode -ne 0 -and $wcRes.ExitCode -ne 3) {
                        $detail = if ($wcRes.Stderr) { $wcRes.Stderr.Trim() } else { "exit code $($wcRes.ExitCode)" }
                        throw "[writer_check_failed] hub task writer-check failed during handover poll ($detail); aborting."
                    }
                    $isBlocked = ($wcRes.ExitCode -eq 3) -or ($wcRes.Json -and $wcRes.Json.blocked -eq $true)
                }
                if ($isBlocked) { $handoverReason = 'handover timed out (is VS Code with LordOfAgent running?)' }
            } elseif ($hoRes.Json -and $hoRes.Json.reason) {
                $handoverReason = "handover refused: $($hoRes.Json.reason)"
            }
        }
    }
    if ($isBlocked) {
        $blockedByVal = if ($wcRes.Json -and $null -ne $wcRes.Json.blockedBy) { $wcRes.Json.blockedBy } else { $null }
        $blockedOut = [ordered]@{
            blocked   = $true
            blockedBy = $blockedByVal
            hint      = 'fork or wait until the user closes it'
            handover  = $handoverReason
        }
        Write-Output ($blockedOut | ConvertTo-Json -Depth 4)
        exit 3
    }
}

$taskId = $null
$taskAlreadyStarted = $false
if ($presetTaskId) {
    $taskId = $presetTaskId
} else {
    $briefArg = if ($PSCmdlet.ParameterSetName -eq 'File') { $resolvedTaskFile } else { Get-BriefCliArg -Text $promptBody }
    $regArgs = [System.Collections.Generic.List[string]]::new()
    $regArgs.Add('task')
    $regArgs.Add('register-and-start')
    $regArgs.Add('--json')
    foreach ($sa in $stateDirArgs) { $regArgs.Add($sa) }
    foreach ($ca in $configDirArgs) { $regArgs.Add($ca) }
    $regArgs.Add('--cli')
    $regArgs.Add('agy')
    if (-not [string]::IsNullOrWhiteSpace($effectiveModel)) {
        $regArgs.Add('--model')
        $regArgs.Add($effectiveModel)
    }
    if (-not [string]::IsNullOrWhiteSpace($effectiveTargetNickname)) {
        $regArgs.Add('--target-nickname')
        $regArgs.Add($effectiveTargetNickname)
    }
    $regArgs.Add('--role')
    $regArgs.Add($effectiveRole)
    $regArgs.Add('--cwd')
    $regArgs.Add($resolvedWorkingDirectory)
    $regArgs.Add('--brief')
    $regArgs.Add($briefArg)
    $regArgs.Add('--log')
    $regArgs.Add($effectiveLogPath)
    $regArgs.Add('--result-path')
    $regArgs.Add($effectiveResultPath)
    $regArgs.Add('--cli-home')
    $regArgs.Add($effectiveAgyHome)
    if ($isResume) {
        $regArgs.Add('--native-session-id')
        $regArgs.Add($ResumeSessionId.Trim())
    }
    if (-not [string]::IsNullOrWhiteSpace($parentTermId)) {
        $regArgs.Add('--parent-term-id')
        $regArgs.Add($parentTermId.Trim())
    }
    if (-not [string]::IsNullOrWhiteSpace($parentTaskId)) {
        $regArgs.Add('--parent-task-id')
        $regArgs.Add($parentTaskId.Trim())
    }
    if (-not [string]::IsNullOrWhiteSpace($ancestorCsv)) {
        $regArgs.Add('--ancestor-pids')
        $regArgs.Add($ancestorCsv)
    }
    $regArgs.Add('--wrapper-pid')
    $regArgs.Add($PID.ToString())

    $regRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($regArgs)
    if (-not $regRes.Ok -and $regRes.Stderr -and ($regRes.Stderr -match "invalid choice:\s*'register-and-start'")) {
        $regArgs[1] = 'register'
        $regRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($regArgs)
        if ($regRes.Ok -and $regRes.Json -and $regRes.Json.task_id) {
            $taskId = [string]$regRes.Json.task_id
            if ($regRes.Json.task) {
                if (-not $effectiveWrapperToken -and $regRes.Json.task.wrapper_token) {
                    $effectiveWrapperToken = [string]$regRes.Json.task.wrapper_token
                }
                if (-not $effectiveExecGen -and $regRes.Json.task.execution_generation) {
                    $effectiveExecGen = [string]$regRes.Json.task.execution_generation
                }
            }
        } else {
            $detail = if ($regRes.Stderr) { $regRes.Stderr.Trim() } elseif ($regRes.Stdout) { $regRes.Stdout.Trim() } else { "exit code $($regRes.ExitCode)" }
            Emit-HubWarningOnce "hub task register failed ($detail); continuing fail-open."
        }
    } elseif ($regRes.Ok -and $regRes.Json -and $regRes.Json.ok -eq $true -and $regRes.Json.task_id) {
        $taskId = [string]$regRes.Json.task_id
        $taskAlreadyStarted = $true
        if ($regRes.Json.task) {
            if (-not $effectiveWrapperToken -and $regRes.Json.task.wrapper_token) {
                $effectiveWrapperToken = [string]$regRes.Json.task.wrapper_token
            }
            if (-not $effectiveExecGen -and $regRes.Json.task.execution_generation) {
                $effectiveExecGen = [string]$regRes.Json.task.execution_generation
            }
        }
    } elseif ($regRes.Json -and $regRes.Json.stage -eq 'start') {
        if ($regRes.Json.task_id) { $taskId = [string]$regRes.Json.task_id }
        if ($regRes.Json.registered -and $regRes.Json.registered.task) {
            if (-not $effectiveWrapperToken -and $regRes.Json.registered.task.wrapper_token) {
                $effectiveWrapperToken = [string]$regRes.Json.registered.task.wrapper_token
            }
            if (-not $effectiveExecGen -and $regRes.Json.registered.task.execution_generation) {
                $effectiveExecGen = [string]$regRes.Json.registered.task.execution_generation
            }
        }
        $taskAlreadyStarted = $true
        $startErr = if ($regRes.Json.error) { [string]$regRes.Json.error } else { $null }
        $detail = if ($regRes.Json.message) { [string]$regRes.Json.message } elseif ($regRes.Stderr) { $regRes.Stderr.Trim() } else { "exit code $($regRes.ExitCode)" }
        if ($startErr -in @('task_cancelled', 'writer_busy', 'stale_generation', 'pinned_account_mismatch', 'lifecycle_unauthorized')) {
            [Console]::Error.WriteLine("[delegate-wrapper] aborting before provider launch: hub task start refused ($startErr): $detail")
            if ($startErr -eq 'writer_busy') { exit 3 }
            exit 2
        }
        Emit-HubWarningOnce "hub task start failed ($detail); continuing."
    } else {
        $detail = if ($regRes.Stderr) { $regRes.Stderr.Trim() } elseif ($regRes.Stdout) { $regRes.Stdout.Trim() } else { "exit code $($regRes.ExitCode)" }
        Emit-HubWarningOnce "hub task register failed ($detail); continuing fail-open."
    }
}

if ($taskId -and -not $taskAlreadyStarted) {
    $startArgs = [System.Collections.Generic.List[string]]::new()
    $startArgs.Add('task')
    $startArgs.Add('start')
    $startArgs.Add('--json')
    foreach ($sa in $stateDirArgs) { $startArgs.Add($sa) }
    foreach ($ca in $configDirArgs) { $startArgs.Add($ca) }
    $startArgs.Add('--task-id')
    $startArgs.Add($taskId)
    $startArgs.Add('--wrapper-pid')
    $startArgs.Add($PID.ToString())
    $startArgs.Add('--cli-home')
    $startArgs.Add($effectiveAgyHome)
    $startArgs.Add('--log')
    $startArgs.Add($effectiveLogPath)
    $startArgs.Add('--result-path')
    $startArgs.Add($effectiveResultPath)
    if ($effectiveExecGen) {
        $startArgs.Add('--generation')
        $startArgs.Add($effectiveExecGen)
    }
    if ($effectiveWrapperToken) {
        $startArgs.Add('--wrapper-token')
        $startArgs.Add($effectiveWrapperToken)
    }

    $startRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($startArgs)
    if (-not $startRes.Ok -or ($null -ne $startRes.Json -and $startRes.Json.ok -ne $true)) {
        $startErr = if ($startRes.Json -and $startRes.Json.error) { [string]$startRes.Json.error } else { $null }
        $detail = if ($startRes.Json -and $startRes.Json.message) { [string]$startRes.Json.message } elseif ($startRes.Stderr) { $startRes.Stderr.Trim() } else { "exit code $($startRes.ExitCode)" }
        if ($presetTaskId -or $startErr -in @('task_cancelled', 'writer_busy', 'stale_generation', 'pinned_account_mismatch', 'lifecycle_unauthorized')) {
            [Console]::Error.WriteLine("[delegate-wrapper] aborting before provider launch: hub task start refused ($startErr): $detail")
            if ($startErr -eq 'writer_busy') { exit 3 }
            exit 2
        }
        Emit-HubWarningOnce "hub task start failed ($detail); continuing."
    } elseif ($startRes.Json -and $startRes.Json.task) {
        if (-not $effectiveExecGen -and $startRes.Json.task.execution_generation) {
            $effectiveExecGen = [string]$startRes.Json.task.execution_generation
        }
    }
}

function Invoke-HubTaskFinish {
    param(
        [string] $TaskIdToFinish,
        [string] $Status,
        [int] $ExitCode,
        [string] $ResultFilePath,
        [string] $ErrorReason,
        [string] $NativeSessionId,
        [string] $CliHome,
        [string] $PermissionWarning
    )
    if (-not $TaskIdToFinish -or -not $pythonExe -or -not $hubPath) { return }
    $finArgs = [System.Collections.Generic.List[string]]::new()
    $finArgs.Add('task')
    $finArgs.Add('finish')
    $finArgs.Add('--json')
    foreach ($sa in $stateDirArgs) { $finArgs.Add($sa) }
    foreach ($ca in $configDirArgs) { $finArgs.Add($ca) }
    $finArgs.Add('--task-id')
    $finArgs.Add($TaskIdToFinish)
    $finArgs.Add('--status')
    $finArgs.Add($Status)
    $finArgs.Add('--exit-code')
    $finArgs.Add($ExitCode.ToString())
    if ($effectiveExecGen) {
        $finArgs.Add('--generation')
        $finArgs.Add($effectiveExecGen)
    }
    if ($effectiveWrapperToken) {
        $finArgs.Add('--wrapper-token')
        $finArgs.Add($effectiveWrapperToken)
    }
    if (-not [string]::IsNullOrWhiteSpace($ResultFilePath)) {
        $finArgs.Add('--result-path')
        $finArgs.Add($ResultFilePath)
        if (Test-Path -LiteralPath $ResultFilePath -PathType Leaf) {
            $finArgs.Add('--last-message-file')
            $finArgs.Add($ResultFilePath)
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($ErrorReason)) {
        $cappedErr = $ErrorReason.Trim()
        if ($cappedErr.Length -gt 400) { $cappedErr = $cappedErr.Substring(0, 400) }
        $finArgs.Add('--error-reason')
        $finArgs.Add($cappedErr)
    }
    if (-not [string]::IsNullOrWhiteSpace($NativeSessionId)) {
        $finArgs.Add('--native-session-id')
        $finArgs.Add($NativeSessionId)
    }
    if (-not [string]::IsNullOrWhiteSpace($CliHome)) {
        $finArgs.Add('--cli-home')
        $finArgs.Add($CliHome)
    }
    if (-not [string]::IsNullOrWhiteSpace($PermissionWarning)) {
        $finArgs.Add('--permission-warning')
        $finArgs.Add($PermissionWarning)
    }

    $finRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($finArgs)
    if (-not $finRes.Ok) {
        $detail = if ($finRes.Stderr) { $finRes.Stderr.Trim() } else { "exit code $($finRes.ExitCode)" }
        Emit-HubWarningOnce "hub task finish failed ($detail); continuing."
    }
}

function Test-IsTestModeActive {
    foreach ($k in @($env:LORDOFAGENT_TEST_MODE, $env:LOA_TEST_HARNESS)) {
        if (-not [string]::IsNullOrWhiteSpace($k) -and $k.Trim() -match '^(?i)(1|true|yes|on)$') {
            return $true
        }
    }
    return $false
}

function Test-ProtectedLivePath {
    param([string] $TargetPath)
    if ([string]::IsNullOrWhiteSpace($TargetPath) -or -not (Test-IsTestModeActive)) {
        return $false
    }
    try {
        $norm = [System.IO.Path]::GetFullPath($TargetPath).TrimEnd('\', '/').ToLowerInvariant()
    } catch {
        return $true
    }
    if ($norm -match '(?i)\.claude-native-home') { return $true }
    $roots = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        foreach ($sub in @('runtime', 'state', 'config')) {
            $roots.Add([System.IO.Path]::GetFullPath((Join-Path (Join-Path $env:LOCALAPPDATA.Trim() 'LordOfAgent') $sub)).TrimEnd('\', '/').ToLowerInvariant())
        }
    }
    $prof = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) { $env:USERPROFILE.Trim() } else { [Environment]::GetFolderPath('UserProfile') }
    if (-not [string]::IsNullOrWhiteSpace($prof)) {
        foreach ($dot in @('.claude', '.codex', '.gemini')) {
            $roots.Add([System.IO.Path]::GetFullPath((Join-Path $prof $dot)).TrimEnd('\', '/').ToLowerInvariant())
        }
        $roots.Add([System.IO.Path]::GetFullPath((Join-Path (Join-Path $prof '.agents') 'skills')).TrimEnd('\', '/').ToLowerInvariant())
    }
    foreach ($r in $roots) {
        if ($norm -eq $r -or $norm.StartsWith($r + '\')) { return $true }
    }
    return $false
}

function Write-AtomicJsonFailOpen {
    param(
        [string] $PathValue,
        [object] $Data
    )
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return }
    if (Test-ProtectedLivePath -TargetPath $PathValue) { return }
    $tmpPath = $null
    try {
        $dir = [System.IO.Path]::GetDirectoryName($PathValue)
        if ($dir -and -not (Test-Path -LiteralPath $dir -PathType Container)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $jsonText = ($Data | ConvertTo-Json -Depth 10) + "`n"
        $tmpPath = "$PathValue.$PID.$([guid]::NewGuid().ToString('N').Substring(0, 8)).tmp"
        [System.IO.File]::WriteAllText($tmpPath, $jsonText, $utf8NoBom)
        for ($attempt = 0; $attempt -lt 6; $attempt++) {
            try {
                if (Test-Path -LiteralPath $PathValue) {
                    [System.IO.File]::Replace($tmpPath, $PathValue, [NullString]::Value)
                } else {
                    [System.IO.File]::Move($tmpPath, $PathValue)
                }
                $tmpPath = $null
                return
            } catch {
                Start-Sleep -Milliseconds 15
            }
        }
    } catch {
        # Fail-open: never fail a task if usage write fails.
    } finally {
        if ($tmpPath -and (Test-Path -LiteralPath $tmpPath)) {
            Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
        }
    }
}

function Get-PropValue {
    param([object] $Obj, [string[]] $Names)
    if ($null -eq $Obj) { return $null }
    foreach ($n in $Names) {
        $prop = $Obj.PSObject.Properties[$n]
        if ($null -ne $prop -and $null -ne $prop.Value) {
            return $prop.Value
        }
    }
    return $null
}

function Get-NonNegInt {
    param([object] $Val)
    if ($null -eq $Val -or $Val -is [bool]) { return [long]0 }
    try {
        $num = [double]$Val
        if ([double]::IsNaN($num) -or [double]::IsInfinity($num) -or $num -le 0) {
            return [long]0
        }
        return [long][Math]::Floor($num)
    } catch {
        return [long]0
    }
}

function Get-AgyUsageProbe {
    param(
        [string] $ModelHint,
        [int] $TimeoutMs = 2500,
        [int] $CacheTtlSeconds = 60,
        [switch] $AllowCached
    )
    # F5: Never run automatic agy usage probes unless privacy.autoAgyUsageProbes is explicitly opted in.
    if (-not $script:allowAutoAgyProbes) {
        return $null
    }
    try {
        $explicitUsageExe = if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_AGY_USAGE_EXE)) { $env:LORDOFAGENT_AGY_USAGE_EXE.Trim() } else { $null }
        $allowInTest = (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_AGY_USAGE_IN_TEST)) -and ($env:LORDOFAGENT_AGY_USAGE_IN_TEST.Trim() -match '^(?i)(1|true|yes|on)$')
        $isTest = Test-IsTestModeActive
        $hasOverrideExe = -not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_AGY_EXE)

        $probeExe = $null
        if ($explicitUsageExe) {
            $probeExe = $explicitUsageExe
        } elseif ($allowInTest -and $agyExe) {
            $probeExe = $agyExe
        } elseif ((-not $isTest) -and (-not $hasOverrideExe) -and $agyExe) {
            $probeExe = $agyExe
        } else {
            return $null
        }
        if (-not $probeExe -or -not (Test-Path -LiteralPath $probeExe -PathType Leaf)) {
            return $null
        }
        Assert-NotClaudeExecutable -ExecutablePath $probeExe

        $probeRealHome = if (-not [string]::IsNullOrWhiteSpace($realHome)) { $realHome } else { [Environment]::GetFolderPath('UserProfile') }
        $cachePath = $null
        if (-not [string]::IsNullOrWhiteSpace($effectiveStateDir)) {
            $cachePath = Join-Path (Join-Path $effectiveStateDir 'usage') 'agy_quota_probe_cache.json'
        }
        if ($AllowCached -and $cachePath -and (-not $explicitUsageExe) -and (Test-Path -LiteralPath $cachePath -PathType Leaf)) {
            try {
                $cachedObj = (Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8) | ConvertFrom-Json
                if ($cachedObj -and $cachedObj.home -eq $probeRealHome -and $cachedObj.observed_at -and $cachedObj.payload) {
                    $obsDt = [DateTime]::Parse([string]$cachedObj.observed_at, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
                    $ageSec = ([DateTime]::UtcNow - $obsDt.ToUniversalTime()).TotalSeconds
                    if ($ageSec -ge 0 -and $ageSec -le $CacheTtlSeconds) {
                        $reuse = [ordered]@{}
                        foreach ($p in $cachedObj.payload.PSObject.Properties) {
                            $reuse[$p.Name] = $p.Value
                        }
                        $reuse['cached'] = $true
                        $reuse['boundary_uncertain'] = $true
                        $reuse['observed_at'] = [string]$cachedObj.observed_at
                        return $reuse
                    }
                }
            } catch { }
        }
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = $utf8NoBom
        $psi.StandardErrorEncoding = $utf8NoBom

        if ($probeExe -match '(?i)\.ps1$') {
            $psi.FileName = 'powershell.exe'
            $psi.Arguments = "-NoProfile -InputFormat None -ExecutionPolicy Bypass -File $(Format-Win32Arg -Arg $probeExe) usage --json"
        } elseif ($probeExe -match '(?i)\.(cmd|bat)$') {
            $psi.FileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
            $psi.Arguments = "/d /s /c `"`"$probeExe`" usage --json`""
        } else {
            $psi.FileName = $probeExe
            $psi.Arguments = 'usage --json'
        }

        foreach ($dropKey in @(
            'AGY_HOME', 'CLI_HUB_TERM_ID', 'CLI_HUB_REOPEN_ID', 'LORDOFAGENT_TERM_ID',
            'LORDOFAGENT_LAUNCH_ID', 'LORDOFAGENT_TASK_ID', 'LORDOFAGENT_PRESET_TASK_ID',
            'LORDOFAGENT_UI_AUTH_URL', 'LORDOFAGENT_UI_AUTH_TOKEN',
            'LORDOFAGENT_STATE_DIR', 'LORDOFAGENT_CONFIG_DIR', 'LORDOFAGENT_RUNTIME_DIR',
            'LORDOFAGENT_CORE_HUB_PATH', 'FAKE_CLI_MARKER', 'FAKE_CLI_ENV_DUMP', 'S0_CLI_ENV_DUMP'
        )) {
            if ($psi.EnvironmentVariables.ContainsKey($dropKey)) {
                $psi.EnvironmentVariables.Remove($dropKey)
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($probeRealHome)) {
            $psi.EnvironmentVariables['HOME'] = $probeRealHome
            $psi.EnvironmentVariables['USERPROFILE'] = $probeRealHome
        }
        if (-not [string]::IsNullOrWhiteSpace($cleanChildPath)) {
            $psi.EnvironmentVariables['PATH'] = $cleanChildPath
        }

        $proc = [System.Diagnostics.Process]::new()
        $proc.StartInfo = $psi
        try {
            if (-not $proc.Start()) { return $null }
            $outTask = $proc.StandardOutput.ReadToEndAsync()
            $null = $proc.StandardError.ReadToEndAsync()
            if (-not $proc.WaitForExit($TimeoutMs)) {
                try { $proc.Kill() } catch { }
                return $null
            }
            $proc.WaitForExit()
            if ($proc.ExitCode -ne 0) { return $null }
            $rawJson = $outTask.GetAwaiter().GetResult()
            if ([string]::IsNullOrWhiteSpace($rawJson)) { return $null }
        } finally {
            $proc.Dispose()
        }

        $obj = $null
        try {
            $obj = $rawJson.Trim() | ConvertFrom-Json
        } catch {
            foreach ($ln in ($rawJson -split "`r?`n")) {
                $cand = $ln.Trim()
                if ($cand.StartsWith('{')) {
                    try { $obj = $cand | ConvertFrom-Json; break } catch { }
                }
            }
        }
        if ($null -eq $obj) { return $null }

        $groups = $null
        $cmdNode = Get-PropValue -Obj $obj -Names @('command')
        if ($cmdNode) {
            $cmdData = Get-PropValue -Obj $cmdNode -Names @('data')
            if ($cmdData) { $groups = Get-PropValue -Obj $cmdData -Names @('groups') }
        }
        if ($null -eq $groups) {
            $dataNode = Get-PropValue -Obj $obj -Names @('data')
            if ($dataNode) { $groups = Get-PropValue -Obj $dataNode -Names @('groups') }
        }
        if ($null -eq $groups) {
            $groups = Get-PropValue -Obj $obj -Names @('groups')
        }
        if ($null -eq $groups) { return $null }

        $poolsMap = [ordered]@{}
        $firstPoolName = $null
        foreach ($grp in @($groups)) {
            if ($null -eq $grp) { continue }
            $gIdRaw = Get-PropValue -Obj $grp -Names @('id', 'name', 'label', 'title')
            $gIdStr = if ($gIdRaw) { [string]$gIdRaw } else { 'default' }
            $gLow = $gIdStr.Trim().ToLowerInvariant()
            $poolKey = if ($gLow -match 'claude|gpt') { 'claude_gpt' } elseif ($gLow -match 'gemini') { 'gemini' } else { $gLow }
            $buckets = Get-PropValue -Obj $grp -Names @('buckets')
            if ($null -eq $buckets) { continue }

            $chosenBucket = $null
            foreach ($b in @($buckets)) {
                $w = [string](Get-PropValue -Obj $b -Names @('window'))
                if ($w.Trim().ToLowerInvariant() -in @('weekly', '7d', 'seven_day', 'sevenday', '7_day')) {
                    $chosenBucket = $b
                    break
                }
            }
            if ($null -eq $chosenBucket) { continue }

            $usedPct = $null
            $remRaw = Get-PropValue -Obj $chosenBucket -Names @('remaining_fraction')
            if ($null -ne $remRaw -and -not ($remRaw -is [bool])) {
                $rf = [double]$remRaw
                if (-not [double]::IsNaN($rf) -and -not [double]::IsInfinity($rf)) {
                    $usedPct = [Math]::Round([Math]::Max(0.0, [Math]::Min(100.0, 100.0 * (1.0 - $rf))), 2)
                }
            } else {
                $upRaw = Get-PropValue -Obj $chosenBucket -Names @('used_percent', 'used_percentage')
                if ($null -ne $upRaw -and -not ($upRaw -is [bool])) {
                    $usedPct = [Math]::Round([Math]::Max(0.0, [Math]::Min(100.0, [double]$upRaw)), 2)
                }
            }
            if ($null -eq $usedPct) { continue }

            $rtRaw = Get-PropValue -Obj $chosenBucket -Names @('reset_time', 'resets_at_iso', 'resets_at')
            $rtIso = $null
            if ($null -ne $rtRaw) {
                try {
                    if ($rtRaw -is [int] -or $rtRaw -is [long] -or $rtRaw -is [double]) {
                        $sec = [double]$rtRaw
                        if ($sec -gt 1e12) { $sec = $sec / 1000.0 }
                        $rtIso = [DateTimeOffset]::FromUnixTimeSeconds([long][Math]::Floor($sec)).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
                    } else {
                        $dto = [DateTimeOffset]::Parse([string]$rtRaw, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal)
                        $rtIso = $dto.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
                    }
                } catch {
                    $rtIso = [string]$rtRaw
                }
            }
            $poolsMap[$poolKey] = [ordered]@{
                pool          = $poolKey
                used_percent  = $usedPct
                resets_at_iso = $rtIso
            }
            if (-not $firstPoolName) { $firstPoolName = $poolKey }
        }

        if ($poolsMap.Count -eq 0) { return $null }
        $targetPool = if ($ModelHint -and $ModelHint.ToLowerInvariant() -match 'claude|gpt') { 'claude_gpt' } else { 'gemini' }
        $selectedPool = if ($poolsMap.Contains($targetPool)) { $targetPool } else { $firstPoolName }
        $sel = $poolsMap[$selectedPool]
        $probeObservedIso = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        return [ordered]@{
            pool          = $sel.pool
            used_percent  = $sel.used_percent
            resets_at_iso = $sel.resets_at_iso
            window        = 'weekly'
            is_weekly     = $true
            observed_at   = $probeObservedIso
            pools         = $poolsMap
        }
    } catch {
        return $null
    }
}

$taskFinished = $false
$exitCode = 1
$quotaStart = $null
$quotaEnd = $null

function Test-PathOrParentIsReparsePoint {
    param(
        [string] $RootDir,
        [string] $TargetPath
    )
    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return $false }
    try {
        $normRoot = [System.IO.Path]::GetFullPath($RootDir).TrimEnd('\', '/')
        $cur = [System.IO.Path]::GetFullPath($TargetPath).TrimEnd('\', '/')
        while (-not [string]::IsNullOrWhiteSpace($cur)) {
            if (Test-Path -LiteralPath $cur) {
                $attr = [System.IO.File]::GetAttributes($cur)
                if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                    return $true
                }
            }
            if ([string]::Equals($cur, $normRoot, [System.StringComparison]::OrdinalIgnoreCase)) { break }
            $parent = Split-Path -Parent $cur
            if (-not $parent -or $parent -eq $cur) { break }
            $cur = $parent
        }
    } catch {
        return $true
    }
    return $false
}

try {
    # Strict opt-in isolation gate (R8 + user ruling):
    # - Isolated home for background agy rounds only
    # - Copy ONLY an explicit login/settings allowlist when source is newer
    # - NEVER delete/prune any file (pruneTopLevelFiles ignored)
    # - NEVER follow or rewrite existing junctions/reparse points
    # - Record copied files in .loa_isolation_sync.json
    $shouldIsolate = (
        ($null -ne $iso) -and
        ($iso.enabled -eq $true) -and
        ($iso.valid -ne $false) -and
        (-not [string]::IsNullOrWhiteSpace([string]$iso.targetDir)) -and
        (-not [string]::IsNullOrWhiteSpace($realHome)) -and
        (-not $isSameAsReal) -and
        [string]::Equals([string]$iso.targetDir, $effectiveAgyHome, [System.StringComparison]::OrdinalIgnoreCase)
    )
    if ($shouldIsolate) {
        $isoTarget = [string]$iso.targetDir
        if (Test-PathOrParentIsReparsePoint -RootDir $isoTarget -TargetPath $isoTarget) {
            throw "[agy_isolation_reparse_root] Isolated home '$isoTarget' is a junction/symlink; refusing to sync."
        }
        $isoCliDir = Join-Path $isoTarget '.gemini\antigravity-cli'
        if (-not (Test-Path -LiteralPath $isoCliDir)) {
            New-Item -ItemType Directory -Path $isoCliDir -Force | Out-Null
        }
        $syncCopied = [System.Collections.Generic.List[object]]::new()
        $syncSkippedJunctions = [System.Collections.Generic.List[string]]::new()
        foreach ($rel in @($iso.syncJunctions)) {
            if ([string]::IsNullOrWhiteSpace([string]$rel)) { continue }
            $relNorm = ([string]$rel).Replace('/', '\').TrimStart('\')
            $src = Join-Path $realHome $relNorm
            $dst = Join-Path $isoTarget $relNorm
            if (Test-Path -LiteralPath $dst) {
                # Never delete or rewrite existing junctions or directories
                continue
            }
            if (Test-Path -LiteralPath $src) {
                $dstParent = Split-Path -Parent $dst
                if (Test-PathOrParentIsReparsePoint -RootDir $isoTarget -TargetPath $dstParent) {
                    $syncSkippedJunctions.Add($relNorm)
                    continue
                }
                if (-not (Test-Path -LiteralPath $dstParent)) {
                    New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
                }
                $null = cmd /c mklink /J "`"$dst`"" "`"$src`""
            }
        }
        if ($iso.syncLoginFiles -eq $true) {
            $allowlist = if ($iso.loginAllowlist -and @($iso.loginAllowlist).Count -gt 0) {
                @($iso.loginAllowlist)
            } else {
                @(
                    '.gemini\google_accounts.json',
                    '.gemini\oauth_creds.json',
                    '.gemini\account.json',
                    '.gemini\credentials.json',
                    '.gemini\.credentials.json',
                    '.gemini\auth.json',
                    '.gemini\settings.json',
                    '.gemini\antigravity-cli\settings.json',
                    '.gitconfig'
                )
            }
            foreach ($relItem in $allowlist) {
                if ([string]::IsNullOrWhiteSpace([string]$relItem)) { continue }
                $relNorm = ([string]$relItem).Replace('/', '\').TrimStart('\')
                $srcPath = Join-Path $realHome $relNorm
                $dstPath = Join-Path $isoTarget $relNorm
                if (-not (Test-Path -LiteralPath $srcPath -PathType Leaf)) { continue }
                if (Test-PathOrParentIsReparsePoint -RootDir $realHome -TargetPath $srcPath) {
                    $syncSkippedJunctions.Add("src:$relNorm")
                    continue
                }
                if (Test-PathOrParentIsReparsePoint -RootDir $isoTarget -TargetPath $dstPath) {
                    $syncSkippedJunctions.Add($relNorm)
                    continue
                }
                $srcItem = Get-Item -LiteralPath $srcPath -Force -ErrorAction SilentlyContinue
                if (-not $srcItem) { continue }
                $shouldCopy = $true
                if (Test-Path -LiteralPath $dstPath -PathType Leaf) {
                    $dstItem = Get-Item -LiteralPath $dstPath -Force -ErrorAction SilentlyContinue
                    if ($dstItem -and $srcItem.LastWriteTimeUtc -le $dstItem.LastWriteTimeUtc) {
                        $shouldCopy = $false
                    }
                }
                if ($shouldCopy) {
                    $dstDir = Split-Path -Parent $dstPath
                    if (-not (Test-Path -LiteralPath $dstDir)) {
                        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
                    }
                    Copy-Item -LiteralPath $srcPath -Destination $dstPath -Force
                    $syncCopied.Add([ordered]@{
                        relPath     = $relNorm
                        srcMtimeUtc = $srcItem.LastWriteTimeUtc.ToString('o')
                    })
                }
            }
            $syncRecord = [ordered]@{
                schemaVersion    = 1
                syncedAt         = [DateTime]::UtcNow.ToString('o')
                realHome         = $realHome
                isolatedHome     = $isoTarget
                copied           = @($syncCopied)
                skippedJunctions = @($syncSkippedJunctions)
            }
            Write-AtomicJsonFailOpen -PathValue (Join-Path $isoCliDir '.loa_isolation_sync.json') -Data $syncRecord
            $enforceLoginCheck = (
                ($env:LORDOFAGENT_REQUIRE_ISOLATED_LOGIN -match '^(?i)(1|true|yes|on)$') -or
                ((-not (Test-IsTestModeActive)) -and [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_AGY_EXE))
            )
            if ($enforceLoginCheck) {
                $loginCandidates = @(
                    '.gemini\google_accounts.json',
                    '.gemini\oauth_creds.json',
                    '.gemini\account.json',
                    '.gemini\credentials.json',
                    '.gemini\.credentials.json',
                    '.gemini\auth.json'
                )
                $hasAnyLogin = $false
                foreach ($lc in $loginCandidates) {
                    if (Test-Path -LiteralPath (Join-Path $isoTarget $lc) -PathType Leaf) {
                        $hasAnyLogin = $true
                        break
                    }
                }
                if (-not $hasAnyLogin) {
                    throw "[agy_isolated_login_missing] Isolated agy home '$isoTarget' is missing login credentials and none were found in real home '$realHome'. Hint: Sign in to agy in your real home so LordOfAgent can sync login files into the isolated home."
                }
            }
        }
    }

    $logParent = [System.IO.Path]::GetDirectoryName($effectiveLogPath)
    if ($logParent -and -not (Test-Path -LiteralPath $logParent -PathType Container)) {
        New-Item -ItemType Directory -Path $logParent -Force | Out-Null
    }
    $resultParent = [System.IO.Path]::GetDirectoryName($effectiveResultPath)
    if ($resultParent -and -not (Test-Path -LiteralPath $resultParent -PathType Container)) {
        New-Item -ItemType Directory -Path $resultParent -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($effectiveLogPath, '', $utf8NoBom)

    $quotaStart = Get-AgyUsageProbe -ModelHint $effectiveModel -TimeoutMs 2500 -AllowCached

    $prevUserProfile = $env:USERPROFILE
    $prevHome = $env:HOME
    $prevEap = $ErrorActionPreference
    $pushed = $false
    $rawOut = [System.Collections.Generic.List[string]]::new()
    $logWriter = $null

    try {
        Restore-ProcessEnvVar -Name 'CLI_HUB_TERM_ID' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'CLI_HUB_REOPEN_ID' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_TERM_ID' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_PRESET_TASK_ID' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_URL' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_TOKEN' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_WRAPPER_TOKEN' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_EXECUTION_GENERATION' -OriginalValue $null
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_TASK_ID' -OriginalValue $taskId
        Restore-ProcessEnvVar -Name 'PATH' -OriginalValue $cleanChildPath
        if (-not $isSameAsReal -and -not [string]::IsNullOrWhiteSpace($effectiveAgyHome)) {
            $env:USERPROFILE = $effectiveAgyHome
            $env:HOME = $effectiveAgyHome
        }

        $logWriter = [System.IO.StreamWriter]::new($effectiveLogPath, $false, $utf8NoBom)
        $logWriter.AutoFlush = $true

        Push-Location -LiteralPath $resolvedWorkingDirectory
        $pushed = $true
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $maxRetainedLines = 2000
        if ($agyExe -match '(?i)\.ps1$') {
            $psQuote = { param([string]$v) "'" + ($v -replace "['\u2018\u2019\u201a\u201b]", '$&$&') + "'" }
            $argParts = @($agyArgs | ForEach-Object { & $psQuote $_ })
            $invLine = "& $(& $psQuote $agyExe)" + $(if ($argParts.Count -gt 0) { ' ' + ($argParts -join ' ') } else { '' })
            $shimDir = if ($resultParent) { $resultParent } else { [System.IO.Path]::GetTempPath() }
            $shimRunner = Join-Path $shimDir ("agy-shim-" + [guid]::NewGuid().ToString('N') + '.ps1')
            try {
                [System.IO.File]::WriteAllText($shimRunner, $invLine + [Environment]::NewLine, $utf8NoBom)
                & powershell.exe -NoProfile -InputFormat None -ExecutionPolicy Bypass -File $shimRunner 2>&1 | ForEach-Object {
                    if ($null -ne $_) {
                        $lineStr = $_.ToString()
                        $logWriter.WriteLine($lineStr)
                        $rawOut.Add($lineStr)
                        if ($rawOut.Count -gt $maxRetainedLines) { $rawOut.RemoveAt(0) }
                    }
                }
            } finally {
                if (Test-Path -LiteralPath $shimRunner) {
                    Remove-Item -LiteralPath $shimRunner -Force -ErrorAction SilentlyContinue
                }
            }
        } else {
            & $agyExe @agyArgs 2>&1 | ForEach-Object {
                if ($null -ne $_) {
                    $lineStr = $_.ToString()
                    $logWriter.WriteLine($lineStr)
                    $rawOut.Add($lineStr)
                    if ($rawOut.Count -gt $maxRetainedLines) { $rawOut.RemoveAt(0) }
                }
            }
        }
        $exitCode = $LASTEXITCODE
    } finally {
        if ($null -ne $logWriter) {
            try { $logWriter.Dispose() } catch { }
            $logWriter = $null
        }
        $ErrorActionPreference = $prevEap
        if ($pushed) {
            Pop-Location
        }
        Restore-ProcessEnvVar -Name 'USERPROFILE' -OriginalValue $prevUserProfile
        Restore-ProcessEnvVar -Name 'HOME' -OriginalValue $prevHome
        Restore-ProcessEnvVar -Name 'CLI_HUB_TERM_ID' -OriginalValue $parentTermId
        Restore-ProcessEnvVar -Name 'CLI_HUB_REOPEN_ID' -OriginalValue $parentReopenId
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_TERM_ID' -OriginalValue $parentLofaTermId
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_PRESET_TASK_ID' -OriginalValue $origPresetTaskId
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_TASK_ID' -OriginalValue $parentTaskId
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_URL' -OriginalValue $origUiAuthUrl
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_UI_AUTH_TOKEN' -OriginalValue $origUiAuthToken
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_WRAPPER_TOKEN' -OriginalValue $origWrapperToken
        Restore-ProcessEnvVar -Name 'LORDOFAGENT_EXECUTION_GENERATION' -OriginalValue $origExecGen
        Restore-ProcessEnvVar -Name 'PATH' -OriginalValue $origPath
    }

    $parsed = $null
    $lines = @($rawOut | Where-Object { $null -ne $_ } | ForEach-Object { $_.ToString() })
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        $line = $lines[$i].Trim()
        if ($line.StartsWith('{') -and $line.Contains('"conversation_id"')) {
            try {
                $parsed = $line | ConvertFrom-Json
                break
            } catch { }
        }
    }

    $joinedAll = ($lines -join "`n").Trim()

    if (-not $parsed) {
        $failCode = if ($exitCode -ne 0) { $exitCode } else { 1 }
        $errReason = if ($joinedAll) { $joinedAll } else { "agy exited with code $failCode without valid JSON output" }
        $permDetail = Test-PermissionDeniedOutput -ErrorText $errReason -ResponseText $null -JoinedOutput $joinedAll
        $permWarning = if ($null -ne $permDetail) { '部分操作未获授权' } else { $null }
        Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status 'failed' -ExitCode $failCode -ResultFilePath $effectiveResultPath -ErrorReason $errReason -NativeSessionId $null -CliHome $effectiveAgyHome -PermissionWarning $permWarning
        $taskFinished = $true

        $errObj = [ordered]@{
            engine                = 'agy'
            model                 = $effectiveModel
            role                  = $effectiveRole
            mode                  = $mode
            modeLabel             = $modeLabel
            workingDirectory      = $resolvedWorkingDirectory
            status                = 'ERROR'
            exitCode              = $exitCode
            permissionDenied      = ($null -ne $permDetail)
            permissionDetail      = $permDetail
            permissionWarning     = $permWarning
            rawOutput             = $joinedAll
            taskId                = $taskId
            resultPath            = $effectiveResultPath
            logPath               = $effectiveLogPath
            finalMessageTruncated = $false
        }
        Write-Output ($errObj | ConvertTo-Json -Depth 10)
        exit $failCode
    }

    $hasErrorFlag = ($parsed.status -eq 'ERROR') -or (-not [string]::IsNullOrWhiteSpace([string]$parsed.error))
    $cliSucceeded = ($exitCode -eq 0) -and (-not $hasErrorFlag)
    $fullResponse = if ($null -ne $parsed.response) { [string]$parsed.response } else { $null }
    $convId = if ($parsed.conversation_id) { [string]$parsed.conversation_id } else { $null }
    $explicitEmptyOk = ($null -ne $parsed.PSObject.Properties['empty_response']) -and ($parsed.empty_response -eq $true)
    $hasValidResponse = (-not [string]::IsNullOrWhiteSpace($fullResponse)) -or $explicitEmptyOk
    $needsReviewEmpty = $cliSucceeded -and (([string]::IsNullOrWhiteSpace($convId)) -or (-not $hasValidResponse))
    $finishStatus = if (-not $cliSucceeded) { 'failed' } elseif ($needsReviewEmpty) { 'needs_review' } else { 'completed' }
    $permDetail = Test-PermissionDeniedOutput -ErrorText ([string]$parsed.error) -ResponseText $fullResponse -JoinedOutput $joinedAll
    $permWarning = if ($null -ne $permDetail) { '部分操作未获授权' } else { $null }

    if ($null -ne $fullResponse) {
        [System.IO.File]::WriteAllText($effectiveResultPath, $fullResponse, $utf8NoBom)
    } elseif ($cliSucceeded -and -not $needsReviewEmpty) {
        [System.IO.File]::WriteAllText($effectiveResultPath, '', $utf8NoBom)
    }

    # Fail-open capture of <task_dir>/usage.json
    try {
        $rawUsageObj = Get-PropValue -Obj $parsed -Names @('usage')
        $parsedModelVal = Get-PropValue -Obj $parsed -Names @('model')
        $usageModelVal = if ($rawUsageObj) { Get-PropValue -Obj $rawUsageObj -Names @('model') } else { $null }
        $effUsageModel = if ($usageModelVal) { [string]$usageModelVal } elseif ($parsedModelVal) { [string]$parsedModelVal } elseif ($effectiveModel) { [string]$effectiveModel } else { $null }

        $rawInVal = Get-PropValue -Obj $rawUsageObj -Names @('input_tokens', 'input', 'prompt_tokens')
        $cachedVal = Get-PropValue -Obj $rawUsageObj -Names @('cached_input_tokens', 'cache_read_tokens', 'cache_read_input_tokens', 'cached_input', 'cached')
        $writeVal = Get-PropValue -Obj $rawUsageObj -Names @('cache_write_tokens', 'cache_write_input_tokens', 'cache_creation_input_tokens', 'cache_write')
        $outVal = Get-PropValue -Obj $rawUsageObj -Names @('output_tokens', 'output', 'completion_tokens')
        $reasonVal = Get-PropValue -Obj $rawUsageObj -Names @('reasoning_output_tokens', 'reasoning_tokens', 'thoughts_tokens', 'thinking_tokens', 'reasoning')
        $rawTotalVal = Get-PropValue -Obj $rawUsageObj -Names @('total_tokens', 'total')
        $hasObservedUsage = (
            ($null -ne $rawUsageObj) -and (
                ($null -ne $rawInVal) -or ($null -ne $cachedVal) -or ($null -ne $writeVal) -or ($null -ne $outVal) -or ($null -ne $rawTotalVal)
            )
        )

        $rawIn = Get-NonNegInt $rawInVal
        $cachedTok = Get-NonNegInt $cachedVal
        $writeTok = Get-NonNegInt $writeVal
        $outTok = Get-NonNegInt $outVal
        $reasonTok = Get-NonNegInt $reasonVal

        # agy reports input_tokens without cache reads, and total_tokens leaves the cache out as well.
        $uncachedIn = $rawIn
        $totalTok = $uncachedIn + $cachedTok + $writeTok + $outTok

        $usageJsonPath = $null
        $usagePayload = $null
        if (-not [string]::IsNullOrWhiteSpace($effectiveResultPath)) {
            $resDir = [System.IO.Path]::GetDirectoryName($effectiveResultPath)
            $resDirName = if ($resDir) { [System.IO.Path]::GetFileName($resDir) } else { '' }
            if ($resDirName -eq $taskId -or $resDirName -ne 'task_logs') {
                $usageJsonPath = Join-Path $resDir 'usage.json'
            } elseif (-not [string]::IsNullOrWhiteSpace($taskId)) {
                $usageJsonPath = Join-Path $resDir ($taskId + '.usage.json')
            } else {
                $resStem = [System.IO.Path]::GetFileNameWithoutExtension($effectiveResultPath)
                if ($resStem.EndsWith('.result')) { $resStem = $resStem.Substring(0, $resStem.Length - 7) }
                $usageJsonPath = Join-Path $resDir ($resStem + '.usage.json')
            }
        }

        if ($usageJsonPath) {
            $obsQuality = if ($hasObservedUsage) { 'observed' } else { 'unavailable' }
            $usagePayload = [ordered]@{
                schemaVersion       = 1
                task_id             = $taskId
                cli                 = 'agy'
                model               = $effUsageModel
                tokens              = [ordered]@{
                    input        = $uncachedIn
                    cached       = $cachedTok
                    cached_input = $cachedTok
                    cache_write  = $writeTok
                    output       = $outTok
                    reasoning    = $reasonTok
                    total        = $totalTok
                }
                observation_quality = $obsQuality
                frozen              = $true
                captured_at         = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
                quota_start         = $quotaStart
                quota_end           = $null
            }
            Write-AtomicJsonFailOpen -PathValue $usageJsonPath -Data $usagePayload
        }
    } catch {
        # Fail-open: never fail a task if usage capture fails.
    }

    $errReason = if (-not $cliSucceeded) {
        if ($parsed.error) { [string]$parsed.error } else { "agy exited with code $exitCode (status=$($parsed.status))" }
    } elseif ($needsReviewEmpty) {
        'agy_empty_or_missing_response'
    } else {
        $null
    }
    if ($errReason -match 'invalid model selection' -and
        $joinedAll -match 'FetchAvailableModels failed:.*(timeout|timed out|deadline exceeded)') {
        $errReason = "agy model list request timed out (FetchAvailableModels). Model availability is unknown. $errReason"
    }
    # Audit §14.1: Commit task finish & release queued follow-up BEFORE optional end quota probe.
    Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status $finishStatus -ExitCode $exitCode -ResultFilePath $effectiveResultPath -ErrorReason $errReason -NativeSessionId $convId -CliHome $effectiveAgyHome -PermissionWarning $permWarning
    $taskFinished = $true

    try {
        if ($usageJsonPath -and $usagePayload) {
            $quotaEnd = Get-AgyUsageProbe -ModelHint $effUsageModel -TimeoutMs 2500
            if ($null -ne $quotaEnd) {
                $usagePayload['quota_end'] = $quotaEnd
                Write-AtomicJsonFailOpen -PathValue $usageJsonPath -Data $usagePayload
                if (-not [string]::IsNullOrWhiteSpace($effectiveStateDir)) {
                    $cPath = Join-Path (Join-Path $effectiveStateDir 'usage') 'agy_quota_probe_cache.json'
                    Write-AtomicJsonFailOpen -PathValue $cPath -Data ([ordered]@{
                        home        = if (-not [string]::IsNullOrWhiteSpace($realHome)) { $realHome } else { [Environment]::GetFolderPath('UserProfile') }
                        observed_at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
                        payload     = $quotaEnd
                    })
                }
            }
        }
    } catch {
        # Best-effort post-finish quota probe; never affects finished task.
    }

    $truncInfo = Truncate-FinalMessage -Text $fullResponse -ResultFilePath $effectiveResultPath -MaxChars 4000

    $resultObj = [ordered]@{
        engine                = 'agy'
        model                 = $effectiveModel
        role                  = $effectiveRole
        mode                  = $mode
        modeLabel             = $modeLabel
        workingDirectory      = $resolvedWorkingDirectory
        conversationId        = $parsed.conversation_id
        status                = $parsed.status
        durationSeconds       = $parsed.duration_seconds
        numTurns              = $parsed.num_turns
        usage                 = $parsed.usage
        response              = $truncInfo.Text
        finalMessage          = $truncInfo.Text
        error                 = $parsed.error
        permissionDenied      = ($null -ne $permDetail)
        permissionDetail      = $permDetail
        permissionWarning     = $permWarning
        exitCode              = $exitCode
        taskId                = $taskId
        resultPath            = $effectiveResultPath
        logPath               = $effectiveLogPath
        finalMessageTruncated = $truncInfo.Truncated
    }
    Write-Output ($resultObj | ConvertTo-Json -Depth 10)

    if ($exitCode -ne 0) {
        exit $exitCode
    }
    exit 0
} catch {
    if ($taskId -and -not $taskFinished) {
        $errMsg = $_.Exception.Message
        $failCode = if ($exitCode -ne 0) { $exitCode } else { 1 }
        Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status 'failed' -ExitCode $failCode -ResultFilePath $effectiveResultPath -ErrorReason $errMsg -NativeSessionId $null -CliHome $effectiveAgyHome
        $taskFinished = $true
    }
    throw
}
