<#
.SYNOPSIS
    Invoke OpenAI Codex CLI via LordOfAgent unified execution planning, task tracking,
    single-writer protection, child environment isolation, and Claude ban enforcement.
.DESCRIPTION
    Runtime-owned delegation wrapper compatible with Windows PowerShell 5.1.
    Delegates configuration, model/effort resolution, permission clamping, launcher
    discovery, and CLI argument construction to 'hub exec plan --json' (failing closed
    if planning fails or refuses), while retaining hub task lifecycle fail-open
    (except explicit writer-check exit 3).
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
    [Alias('Thinking')]
    [ValidateSet('low', 'medium', 'high', 'xhigh', 'max', 'ultra')]
    [string] $ReasoningEffort,
    [ValidateSet('read-only', 'workspace-write', 'danger-full-access', 'yolo')]
    [string] $Sandbox,
    [string] $ResumeSessionId,
    [string] $ForkSessionId,
    [string] $CodexHome,
    [ValidateRange(30, 86400)]
    [int] $TimeoutSeconds = 43200,
    [switch] $DryRun,
    [string] $LogPath,
    [string] $ResultPath,
    [ValidateSet('worker', 'reviewer', 'commander')]
    [string] $Role = 'worker',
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

$resolvedWorkingDirectory = (Resolve-Path -LiteralPath $WorkingDirectory -ErrorAction Stop).Path

if ($PSCmdlet.ParameterSetName -eq 'File') {
    $resolvedTaskFile = (Resolve-Path -LiteralPath $TaskFile -ErrorAction Stop).Path
    $taskText = [System.IO.File]::ReadAllText($resolvedTaskFile, [System.Text.Encoding]::UTF8)
} else {
    $taskText = $Task
}

if ([string]::IsNullOrWhiteSpace($taskText)) {
    throw 'Task content must be non-empty.'
}

$effectiveRole = if (-not $PSBoundParameters.ContainsKey('Role') -and $Sandbox -eq 'read-only') {
    'reviewer'
} else {
    $Role.ToLowerInvariant()
}

$isResume = -not [string]::IsNullOrWhiteSpace($ResumeSessionId)
$isFork = -not [string]::IsNullOrWhiteSpace($ForkSessionId)
if ($isResume -and $isFork) {
    throw 'Specify at most one of -ResumeSessionId or -ForkSessionId.'
}
$mode = if ($isResume) { 'resume' } elseif ($isFork) { 'fork' } else { 'new' }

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
$planArgs.Add('codex')
$planArgs.Add('--role')
$planArgs.Add($effectiveRole)
$planArgs.Add('--mode')
$planArgs.Add($mode)
$planArgs.Add('--cwd')
$planArgs.Add($resolvedWorkingDirectory)
if (-not [string]::IsNullOrWhiteSpace($Model)) {
    $planArgs.Add("--model=$($Model.Trim())")
}
if (-not [string]::IsNullOrWhiteSpace($ReasoningEffort)) {
    $planArgs.Add('--effort')
    $planArgs.Add($ReasoningEffort.Trim().ToLowerInvariant())
}
if (-not [string]::IsNullOrWhiteSpace($Sandbox)) {
    $planArgs.Add('--sandbox')
    $planArgs.Add($Sandbox.Trim().ToLowerInvariant())
}
$requestedCodexHome = if (-not [string]::IsNullOrWhiteSpace($CodexHome)) {
    $CodexHome.Trim()
} elseif (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_PINNED_HOME)) {
    $env:LORDOFAGENT_PINNED_HOME.Trim()
} else {
    $null
}
if ($requestedCodexHome) {
    $planArgs.Add('--codex-home')
    $planArgs.Add($requestedCodexHome)
}
if ($isResume) {
    $planArgs.Add('--resume-sid')
    $planArgs.Add($ResumeSessionId.Trim())
} elseif ($isFork) {
    $planArgs.Add('--fork-sid')
    $planArgs.Add($ForkSessionId.Trim())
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

$tempInlineTaskFile = $null
try {
    if ($PSCmdlet.ParameterSetName -eq 'File') {
        $planArgs.Add("--task-file=$resolvedTaskFile")
    } elseif ($taskText.Length -le 12000) {
        $planArgs.Add("--task-text=$taskText")
    } else {
        $inlineDir = if (-not [string]::IsNullOrWhiteSpace($ResultPath)) {
            [System.IO.Path]::GetDirectoryName((Resolve-CallerPath -PathValue $ResultPath))
        } else {
            [System.IO.Path]::GetTempPath()
        }
        if ($inlineDir -and -not (Test-Path -LiteralPath $inlineDir -PathType Container)) {
            New-Item -ItemType Directory -Path $inlineDir -Force | Out-Null
        }
        $tempInlineTaskFile = Join-Path $inlineDir ("codex-task-" + [guid]::NewGuid().ToString('N') + '.txt')
        [System.IO.File]::WriteAllText($tempInlineTaskFile, $taskText, $utf8NoBom)
        $planArgs.Add("--task-file=$tempInlineTaskFile")
    }

    $planRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($planArgs)
} finally {
    if ($tempInlineTaskFile -and (Test-Path -LiteralPath $tempInlineTaskFile)) {
        Remove-Item -LiteralPath $tempInlineTaskFile -Force -ErrorAction SilentlyContinue
    }
}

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
$effectiveModel = if ($null -ne $plan.model -and -not [string]::IsNullOrWhiteSpace([string]$plan.model)) { [string]$plan.model } else { $null }
$effectiveTargetNickname = if ($plan.target -and $null -ne $plan.target.nickname -and -not [string]::IsNullOrWhiteSpace([string]$plan.target.nickname)) { [string]$plan.target.nickname } else { $null }
$effectiveEffort = if ($null -ne $plan.effort -and -not [string]::IsNullOrWhiteSpace([string]$plan.effort)) { [string]$plan.effort } else { $null }
$effectiveSandbox = if ($null -ne $plan.sandbox -and -not [string]::IsNullOrWhiteSpace([string]$plan.sandbox)) { [string]$plan.sandbox } else { 'workspace-write' }
$effectiveRole = if ($null -ne $plan.role -and -not [string]::IsNullOrWhiteSpace([string]$plan.role)) { [string]$plan.role } else { $effectiveRole }
$effectiveCodexHome = [string]$plan.cliHome
$effectiveLogPath = [string]$plan.logPath
$effectiveResultPath = [string]$plan.resultPath
$arguments = @($plan.arguments)
$effectiveTask = if ($PSCmdlet.ParameterSetName -eq 'File') { [string]$plan.task } else { $taskText }
$strippedEnvVars = @('CLI_HUB_TERM_ID', 'CLI_HUB_REOPEN_ID', 'LORDOFAGENT_TERM_ID', 'LORDOFAGENT_UI_AUTH_URL', 'LORDOFAGENT_UI_AUTH_TOKEN')
$strippedPathDirs = @($plan.strippedPathDirs)
$cleanChildPath = [string]$plan.cleanPath
$launcherExecutable = if ($plan.executable) { [string]$plan.executable } else { $null }
$codexRuntimeModule = if ($plan.codexRuntimeModule) { [string]$plan.codexRuntimeModule } else { $null }
$useProxyCheck = [bool]$plan.useProxyCheck
$forbiddenPatterns = @($plan.forbiddenModelPatterns)
$readAccountUsageFiles = if ($plan.privacy -and $null -ne $plan.privacy.readAccountUsageFiles) {
    [bool]$plan.privacy.readAccountUsageFiles
} else {
    $false
}

if ($launcherExecutable) {
    Assert-NotClaudeExecutable -ExecutablePath $launcherExecutable
}

if ($DryRun) {
    $dryRequest = [ordered]@{
        engine           = 'codex'
        mode             = $mode
        role             = $effectiveRole
        workingDirectory = $resolvedWorkingDirectory
        model            = $effectiveModel
        reasoningEffort  = $effectiveEffort
        sandbox          = $effectiveSandbox
        resumeSessionId  = if ($isResume) { $ResumeSessionId.Trim() } else { $null }
        forkSessionId    = if ($isFork) { $ForkSessionId.Trim() } else { $null }
        timeoutSeconds   = $TimeoutSeconds
        cliHome          = $effectiveCodexHome
        claudeBanChecked = $true
        strippedEnvVars  = $strippedEnvVars
        strippedPathDirs = $strippedPathDirs
        hubPath          = $hubPath
        logPath          = $effectiveLogPath
        resultPath       = $effectiveResultPath
        arguments        = $arguments
        task             = $effectiveTask
    }
    if ($launcherExecutable) {
        $dryRequest['executable'] = $launcherExecutable
    }
    Write-Output ($dryRequest | ConvertTo-Json -Depth 10)
    return
}

$runner = Join-Path $PSScriptRoot 'invoke_codex.js'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw "Missing Codex runner script: $runner"
}
$nodeExe = $null
if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_NODE_EXE)) {
    $candNode = $env:LORDOFAGENT_NODE_EXE.Trim()
    if (Test-Path -LiteralPath $candNode -PathType Leaf) {
        $nodeExe = $candNode
    }
}
if (-not $nodeExe -and $null -ne $plan.nodeExecutable -and -not [string]::IsNullOrWhiteSpace([string]$plan.nodeExecutable)) {
    $candPlanNode = ([string]$plan.nodeExecutable).Trim()
    if (Test-Path -LiteralPath $candPlanNode -PathType Leaf) {
        $nodeExe = $candPlanNode
    }
}
if (-not $nodeExe) {
    $nodeCmd = Get-Command node -ErrorAction Stop
    $nodeExe = $nodeCmd.Source
}
if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
    throw "Node executable not found. Configure profile.json paths.node or LORDOFAGENT_NODE_EXE."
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

# Strip UI auth credentials once hub exec plan has consumed/validated authorization.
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
    $wcArgs.Add('codex')
    $wcArgs.Add('--native-session-id')
    $wcArgs.Add($ResumeSessionId.Trim())
    $wcArgs.Add('--cli-home')
    $wcArgs.Add($effectiveCodexHome)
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
    $briefArg = if ($PSCmdlet.ParameterSetName -eq 'File') { $resolvedTaskFile } else { Get-BriefCliArg -Text $effectiveTask }
    $regArgs = [System.Collections.Generic.List[string]]::new()
    $regArgs.Add('task')
    $regArgs.Add('register-and-start')
    $regArgs.Add('--json')
    foreach ($sa in $stateDirArgs) { $regArgs.Add($sa) }
    foreach ($ca in $configDirArgs) { $regArgs.Add($ca) }
    $regArgs.Add('--cli')
    $regArgs.Add('codex')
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
    $regArgs.Add($effectiveCodexHome)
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
    $startArgs.Add($effectiveCodexHome)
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
        [string] $CliHome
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

    $finRes = Invoke-HubCommand -PythonExe $pythonExe -HubPyPath $hubPath -HubArgs @($finArgs)
    if (-not $finRes.Ok) {
        $detail = if ($finRes.Stderr) { $finRes.Stderr.Trim() } else { "exit code $($finRes.ExitCode)" }
        Emit-HubWarningOnce "hub task finish failed ($detail); continuing."
    }
}

$tempFile = $null
$taskFinished = $false
$nodeExit = 1
$stdoutLines = [System.Collections.Generic.List[string]]::new()
$stderrLines = [System.Collections.Generic.List[string]]::new()

try {
    $logParent = [System.IO.Path]::GetDirectoryName($effectiveLogPath)
    if ($logParent -and -not (Test-Path -LiteralPath $logParent -PathType Container)) {
        New-Item -ItemType Directory -Path $logParent -Force | Out-Null
    }
    $resultParent = [System.IO.Path]::GetDirectoryName($effectiveResultPath)
    if ($resultParent -and -not (Test-Path -LiteralPath $resultParent -PathType Container)) {
        New-Item -ItemType Directory -Path $resultParent -Force | Out-Null
    }
    # R11: Keep temporary request JSON inside the owned task directory (never OS %TEMP% when task dir exists)
    $reqDir = if ($resultParent) { $resultParent } else { [System.IO.Path]::GetTempPath() }
    $tempFile = Join-Path $reqDir ("codex-req-" + [guid]::NewGuid().ToString('N') + '.json')

    $isTestMode = $env:LORDOFAGENT_TEST_MODE -match '^(?i)(1|true|yes|on)$'
    $effectiveStateDir = if (-not [string]::IsNullOrWhiteSpace($env:LORDOFAGENT_STATE_DIR)) {
        $env:LORDOFAGENT_STATE_DIR.Trim()
    } elseif (-not $isTestMode -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        Join-Path (Join-Path $env:LOCALAPPDATA.Trim() 'LordOfAgent') 'state'
    } else {
        $null
    }

    $usageJsonPath = $null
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
    $codexHomeKey = $null
    $codexQuotaPath = $null
    if ($effectiveStateDir) {
        if (-not [string]::IsNullOrWhiteSpace($effectiveCodexHome)) {
            $normCx = [System.IO.Path]::GetFullPath($effectiveCodexHome).ToLowerInvariant().TrimEnd('\', '/')
            $sha = [System.Security.Cryptography.SHA256]::Create()
            try {
                $hBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("codex|$normCx"))
                $h16 = ([System.BitConverter]::ToString($hBytes).Replace('-', '').ToLowerInvariant()).Substring(0, 16)
            } finally {
                $sha.Dispose()
            }
            $codexHomeKey = "codex:$h16"
            $codexQuotaPath = Join-Path (Join-Path $effectiveStateDir 'usage') ("codex_quota_$h16.json")
        } else {
            $codexQuotaPath = Join-Path (Join-Path $effectiveStateDir 'usage') 'codex_quota.json'
        }
    }

    # Codex builds sandboxed shell environments from shell_environment_policy; with
    # inherit="core" (or the elevated Windows sandbox) LORDOFAGENT_TASK_ID never reaches
    # hub commands the model runs, so pin it through a per-invocation override.
    if ($taskId -and $arguments.Count -gt 0 -and $arguments[0] -eq 'exec') {
        $taskIdOverride = 'shell_environment_policy.set.LORDOFAGENT_TASK_ID="' + $taskId + '"'
        $arguments = @('exec', '-c', $taskIdOverride) + @($arguments | Select-Object -Skip 1)
    }
    $request = [ordered]@{
        engine                 = 'codex'
        mode                   = $mode
        role                   = $effectiveRole
        workingDirectory       = $resolvedWorkingDirectory
        model                  = $effectiveModel
        reasoningEffort        = $effectiveEffort
        sandbox                = $effectiveSandbox
        resumeSessionId        = if ($isResume) { $ResumeSessionId.Trim() } else { $null }
        forkSessionId          = if ($isFork) { $ForkSessionId.Trim() } else { $null }
        timeoutSeconds         = $TimeoutSeconds
        cliHome                = $effectiveCodexHome
        codexHomeKey           = $codexHomeKey
        executable             = $launcherExecutable
        codexRuntimeModule     = $codexRuntimeModule
        useProxyCheck          = $useProxyCheck
        forbiddenModelPatterns = @($forbiddenPatterns)
        taskId                 = $taskId
        stateDir               = $effectiveStateDir
        logPath                = $effectiveLogPath
        resultPath             = $effectiveResultPath
        usageJsonPath          = $usageJsonPath
        codexQuotaPath         = if ($readAccountUsageFiles) { $codexQuotaPath } else { $null }
        readAccountUsageFiles  = $readAccountUsageFiles
        arguments              = $arguments
        task                   = $effectiveTask
    }
    $requestJson = $request | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($tempFile, $requestJson, $utf8NoBom)

    $prevEap = $ErrorActionPreference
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

        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $mergedOut = & $nodeExe $runner $tempFile 2>&1
        $nodeExit = $LASTEXITCODE
        $maxStderrTailLines = 500
        foreach ($item in @($mergedOut)) {
            if ($item -is [System.Management.Automation.ErrorRecord]) {
                $stderrLines.Add($item.ToString())
                if ($stderrLines.Count -gt $maxStderrTailLines) {
                    $stderrLines.RemoveAt(0)
                }
            } elseif ($null -ne $item) {
                $stdoutLines.Add($item.ToString())
            }
        }
    } finally {
        $ErrorActionPreference = $prevEap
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

    if ($nodeExit -ne 0) {
        foreach ($errLine in $stderrLines) {
            [Console]::Error.WriteLine($errLine)
        }
        $errDetail = ($stderrLines -join "`n").Trim()
        $reason = if ($errDetail) { $errDetail } else { "invoke_codex.js failed with exit code $nodeExit" }
        Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status 'failed' -ExitCode $nodeExit -ResultFilePath $effectiveResultPath -ErrorReason $reason -NativeSessionId $null -CliHome $effectiveCodexHome
        $taskFinished = $true
        throw $reason
    }

    $stdoutJoined = ($stdoutLines -join "`n").Trim()
    $codexResult = $stdoutJoined | ConvertFrom-Json

    $fullFinalMessage = if ($null -ne $codexResult.finalMessage) { [string]$codexResult.finalMessage } else { '' }
    [System.IO.File]::WriteAllText($effectiveResultPath, $fullFinalMessage, $utf8NoBom)

    $cliExitCode = if ($null -ne $codexResult.exitCode) { [int]$codexResult.exitCode } else { 0 }
    $nativeSid = if ($codexResult.sessionId) { [string]$codexResult.sessionId } else { $null }
    Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status 'completed' -ExitCode $cliExitCode -ResultFilePath $effectiveResultPath -ErrorReason $null -NativeSessionId $nativeSid -CliHome $effectiveCodexHome
    $taskFinished = $true

    $truncInfo = Truncate-FinalMessage -Text $fullFinalMessage -ResultFilePath $effectiveResultPath -MaxChars 4000
    $outObj = [ordered]@{
        engine                = $codexResult.engine
        codexVersion          = $codexResult.codexVersion
        mode                  = $codexResult.mode
        sessionId             = $codexResult.sessionId
        sessionPath           = $codexResult.sessionPath
        model                 = $codexResult.model
        verifiedModel         = $codexResult.verifiedModel
        reasoningEffort       = $codexResult.reasoningEffort
        verifiedEffort        = $codexResult.verifiedEffort
        sandbox               = $codexResult.sandbox
        usage                 = $codexResult.usage
        finalMessage          = $truncInfo.Text
        exitCode              = $cliExitCode
        taskId                = $taskId
        resultPath            = $effectiveResultPath
        logPath               = $effectiveLogPath
        finalMessageTruncated = $truncInfo.Truncated
    }
    Write-Output ($outObj | ConvertTo-Json -Depth 10)
} catch {
    if ($taskId -and -not $taskFinished) {
        $errMsg = $_.Exception.Message
        Invoke-HubTaskFinish -TaskIdToFinish $taskId -Status 'failed' -ExitCode $nodeExit -ResultFilePath $effectiveResultPath -ErrorReason $errMsg -NativeSessionId $null -CliHome $effectiveCodexHome
        $taskFinished = $true
    }
    throw
} finally {
    if ($tempFile -and (Test-Path -LiteralPath $tempFile)) {
        Remove-Item -LiteralPath $tempFile -Force -ErrorAction SilentlyContinue
    }
}
