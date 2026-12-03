/**
 * powershell-install-frame — the shape every Windows install script shares.
 *
 * A Windows install line is `irm <script> | iex`, run in the person's own PowerShell window. Two
 * things follow from that:
 *
 * - `exit` ends the HOST, not the script: the window closes and takes the last message with it.
 *   So the script body runs inside one script block, and a step that has to stop sets
 *   $LASTEXITCODE and returns from that block (PS_STOP). Nothing in the body calls `exit`; the
 *   window stays open and the reason stays on screen.
 * - Anything the script sets with `$x = …` would otherwise land in the person's session (iex runs
 *   in the caller's scope), including `$ErrorActionPreference = 'Stop'`. Inside the block it does
 *   not.
 *
 * The frame also turns off the download progress banner (PowerShell 5.1 redraws it per buffer,
 * which makes a download many times slower) and resolves TEMP to its long form: a TEMP given as a
 * short 8.3 path (any user name with a space or more than eight characters) makes PowerShell 5.1's
 * Remove-Item throw a terminating PSArgumentException that `-ErrorAction SilentlyContinue` does
 * not stop. Removal goes through Remove-ProvianPath, which never throws.
 */

/** How a PowerShell install step stops: exit code 1, back out of the install block, window open. */
export const PS_STOP = '$global:LASTEXITCODE = 1; return';

/** Helpers every Windows install script defines inside its block. */
export const PS_FRAME_HELPERS = `function Say($m) { [Console]::Error.WriteLine($m) }
function Remove-ProvianPath($p) {
  foreach ($one in @($p)) {
    if (-not $one) { continue }
    try {
      if (Test-Path -LiteralPath $one) { Remove-Item -LiteralPath $one -Recurse -Force -ErrorAction Stop }
    } catch { }
  }
}
foreach ($tempVar in 'TEMP', 'TMP') {
  $tempPath = [Environment]::GetEnvironmentVariable($tempVar, 'Process')
  if ($tempPath) {
    try { [Environment]::SetEnvironmentVariable($tempVar, (Get-Item -LiteralPath $tempPath -ErrorAction Stop).FullName, 'Process') } catch { }
  }
}`;

/**
 * Wrap a Windows install script. `header` is the leading comment block (outside the script block,
 * so a reader sees it first); `body` is everything that runs. Throws if the body still exits the
 * host, so a fragment that regresses to `exit` cannot be built into a script.
 */
export function psInstallFrame(header: string, body: string): string {
  const exits = psHostExits(body);
  if (exits.length > 0) throw new Error(`a Windows install script must not exit the host: ${exits[0]}`);
  return `${header.replace(/\n+$/, '')}
& {
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${PS_FRAME_HELPERS}

${body.replace(/\n+$/, '')}
}
`;
}

/**
 * The lines of a PowerShell script that would end the host when it runs under `irm | iex`: an
 * `exit` statement anywhere outside a here-string. (The verifier JavaScript a script carries in a
 * here-string calls process.exit, which is JavaScript, not PowerShell.)
 */
export function psHostExits(script: string): string[] {
  const out: string[] = [];
  let inHereString = false;
  for (const line of script.split('\n')) {
    if (inHereString) {
      if (/^'@/.test(line) || /^"@/.test(line)) inHereString = false;
      continue;
    }
    if (/@'\s*$/.test(line) || /@"\s*$/.test(line)) { inHereString = true; continue; }
    const code = line.replace(/#.*$/, '');
    if (/(^|[;{}\s])exit(\s|;|$)/i.test(code)) out.push(line.trim());
  }
  return out;
}

/**
 * PowerShell: put ~\.provian\bin (where the provian.cmd command lives) on this user's PATH, so
 * \`provian\` runs in PowerShell and cmd. Only HKCU\Environment is written, so no administrator
 * rights are needed; the value keeps its registry type and any %VARIABLE% in it stays unexpanded.
 * Running programs are told the environment changed, and this window gets it at once. Runs inside
 * psInstallFrame after verifiedBundleFetchPs ($provianHome).
 */
export function provianCommandOnPathPs(): string {
  return `# The provian command: ~\\.provian\\bin\\provian.cmd, on this user's PATH (no administrator rights).
$provianBin = Join-Path $provianHome 'bin'
New-Item -ItemType Directory -Force -Path $provianBin | Out-Null
try {
  $envKey = Get-Item -LiteralPath 'HKCU:\\Environment'
  $userPath = [string]$envKey.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  $pathKind = 'ExpandString'
  if ($envKey.GetValueNames() -contains 'Path' -and $envKey.GetValueKind('Path') -eq 'String') { $pathKind = 'String' }
  $pathParts = @($userPath -split ';' | Where-Object { $_ })
  $onPath = @($pathParts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\') -ieq $provianBin.TrimEnd('\\') })
  if ($onPath.Count -eq 0) {
    New-ItemProperty -Path 'HKCU:\\Environment' -Name 'Path' -PropertyType $pathKind -Value ((@($pathParts) + $provianBin) -join ';') -Force | Out-Null
    # Removing a value that is not there still tells running programs the environment changed.
    [Environment]::SetEnvironmentVariable('PROVIAN_PATH_REFRESH', $null, 'User')
  }
} catch {
  Say "Could not add $provianBin to your PATH. Run Provian's commands as: & \`"$provianBin\\provian.cmd\`" help"
}
if (-not (@($env:Path -split ';') -contains $provianBin)) { $env:Path = "$env:Path;$provianBin" }`;
}
