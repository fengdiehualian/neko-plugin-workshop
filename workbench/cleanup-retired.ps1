# Retired program files cleanup (ASCII-only: Chinese Windows reads BOM-less .ps1 files as GBK).
# Reads workbench/retired-files.json (exact relative path + old sha256) and removes ONLY those files
# under -Root when the file on disk still has the old sha256. It never removes directories, never
# follows reparse points, never touches runtime\, workspace\, wb-studio.config.json, linked plugin
# folders or sandbox folders, and rejects wildcards, absolute paths, .. segments and protected paths.
# Called only after a package was fully unpacked and verified (install.cmd update mode and
# extract-update.ps1). On hash mismatch, rejection or failure the file is kept and the action is
# appended to <Root>\retired-files.log. Always exits 0: a cleanup problem cannot fail an update.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [string]$Manifest = ""
)
$ErrorActionPreference = 'Stop'
if (-not $Manifest) { $Manifest = [IO.Path]::Combine($PSScriptRoot, 'retired-files.json') }
$rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
$logPath = [IO.Path]::Combine($rootFull, 'retired-files.log')
$utf8 = [System.Text.UTF8Encoding]::new($false)
function Write-Log([string]$line) {
  try { [IO.File]::AppendAllText($logPath, ($line + "`r`n"), $utf8) } catch {}
  [Console]::Out.WriteLine($line)
}
function Test-SafeRelPath([string]$rel) {
  if ([string]::IsNullOrEmpty($rel)) { return $false }
  # Only plain relative forward-slash paths: no wildcard, no drive, no backslash, no empty/dot segments, no trailing dot.
  if ($rel -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)+$') { return $false }
  foreach ($part in $rel.Split('/')) {
    if ($part -eq '.' -or $part -eq '..' -or $part.EndsWith('.')) { return $false }
  }
  $lower = $rel.ToLowerInvariant()
  if ($lower -eq 'wb-studio.config.json' -or $lower -eq 'runtime' -or $lower -eq 'workspace') { return $false }
  foreach ($dir in @('runtime/', 'workspace/', 'market-corpus/', '_engine/', '_tools/', '_bin/', '_py/', '_site/', '_zcode/')) {
    if ($lower.StartsWith($dir, [StringComparison]::Ordinal)) { return $false }
  }
  return $true
}
try {
  if (-not [IO.File]::Exists($Manifest)) {
    Write-Log ("retired cleanup: manifest not found, nothing removed: " + $Manifest)
    exit 0
  }
  try {
    $doc = ([IO.File]::ReadAllText($Manifest, [Text.Encoding]::UTF8)) | ConvertFrom-Json
  } catch {
    Write-Log ("retired cleanup: cannot parse manifest, nothing removed: " + $_.Exception.Message)
    exit 0
  }
  if ($null -eq $doc -or $null -eq $doc.files) {
    Write-Log "retired cleanup: manifest has no files list, nothing removed"
    exit 0
  }
  $entries = @()
  $bad = @()
  foreach ($it in @($doc.files)) {
    $rel = ""
    $sha = ""
    if ($null -ne $it) {
      if ($it.path -is [string]) { $rel = $it.path }
      if ($it.sha256 -is [string]) { $sha = $it.sha256 }
    }
    if (-not (Test-SafeRelPath $rel)) { $bad += ("unsafe path: " + $rel); continue }
    if ($sha -notmatch '^[0-9a-fA-F]{64}$') { $bad += ("bad sha256: " + $rel); continue }
    $entries += [pscustomobject]@{ Path = $rel; Sha256 = $sha.ToLowerInvariant() }
  }
  if ($bad.Count -gt 0) {
    # Fail closed: one bad entry rejects the whole manifest, so a mistake in the list can never delete anything.
    foreach ($b in $bad) { Write-Log ("retired cleanup: rejected manifest entry (" + $b + "), nothing removed") }
    exit 0
  }
  if ($entries.Count -eq 0) { exit 0 }
  if (-not [IO.Directory]::Exists($rootFull)) {
    Write-Log ("retired cleanup: root not found, nothing removed: " + $rootFull)
    exit 0
  }
  $rootPrefix = $rootFull + '\'
  foreach ($e in $entries) {
    $rel = $e.Path
    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($rootFull, $rel.Replace('/', '\')))
    if (-not $target.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      Write-Log ("retired cleanup: rejected path outside root: " + $rel)
      continue
    }
    if ([IO.Directory]::Exists($target)) {
      Write-Log ("retired cleanup: skipped directory (never removed): " + $rel)
      continue
    }
    if (-not [IO.File]::Exists($target)) { continue }
    try {
      $attr = [IO.File]::GetAttributes($target)
      if (($attr -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        Write-Log ("retired cleanup: skipped reparse point (kept): " + $rel)
        continue
      }
      # Use .NET SHA256 instead of Get-FileHash: when Windows PowerShell 5.1 is launched from
      # PowerShell 7, an inherited PSModulePath can prevent Microsoft.PowerShell.Utility from loading.
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $fs = [System.IO.File]::OpenRead($target)
      try {
        $hashBytes = $sha.ComputeHash($fs)
      } finally {
        $fs.Dispose()
        $sha.Dispose()
      }
      $hash = [BitConverter]::ToString($hashBytes).Replace('-', '')
    } catch {
      Write-Log ("retired cleanup: cannot hash, kept: " + $rel + " (" + $_.Exception.Message + ")")
      continue
    }
    if (-not [String]::Equals($hash, $e.Sha256, [StringComparison]::OrdinalIgnoreCase)) {
      Write-Log ("retired cleanup: hash mismatch, kept: " + $rel + " expected=" + $e.Sha256 + " got=" + $hash.ToLowerInvariant())
      continue
    }
    try {
      $delAttr = [IO.File]::GetAttributes($target)
      if (($delAttr -band [IO.FileAttributes]::ReadOnly) -ne 0) {
        [IO.File]::SetAttributes($target, ($delAttr -band (-bnot [IO.FileAttributes]::ReadOnly)))
      }
      [IO.File]::Delete($target)
      Write-Log ("retired cleanup: removed: " + $rel)
    } catch {
      Write-Log ("retired cleanup: remove failed, kept: " + $rel + " (" + $_.Exception.Message + ")")
    }
  }
} catch {
  Write-Log ("retired cleanup: unexpected error, nothing else removed: " + $_.Exception.Message)
}
exit 0
