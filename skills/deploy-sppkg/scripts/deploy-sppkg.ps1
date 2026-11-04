<#
.SYNOPSIS
  Uploads an SPFx .sppkg to the tenant app catalog and deploys (publishes) it.

.DESCRIPTION
  Project-agnostic: everything project-specific is passed in as parameters.
  Sign-in is interactive (browser) by default, or -DeviceLogin for a code.

  PnP.PowerShell 3.x needs an Entra app ClientId. Resolution order:
    -ClientId, $env:ENTRAID_CLIENT_ID, $env:ENTRAID_APP_ID,
    <project>/scripts/.local/entra-client-id, ~/.config/sppkg-deploy/<tenant>.clientid
  -BootstrapEntraApp registers one (Register-PnPEntraIDApp) and caches it per tenant.

  Normally called by deploy-sppkg.sh; can also be run on its own.

.EXAMPLE
  pwsh ./deploy-sppkg.ps1 -AppCatalogUrl https://contoso.sharepoint.com/sites/appcatalog `
    -PackagePath ./sharepoint/solution/my-solution.sppkg
#>
param(
  [Parameter(Mandatory = $true)][string] $AppCatalogUrl,
  [Parameter(Mandatory = $true)][string] $PackagePath,
  [string] $ClientId = "",
  [string] $ProjectRoot = (Get-Location).Path,
  [switch] $DeviceLogin,
  [switch] $SkipFeatureDeployment,
  [switch] $BootstrapEntraApp
)

$ErrorActionPreference = "Stop"

if (-not (Get-Module -ListAvailable -Name PnP.PowerShell)) {
  throw "PnP.PowerShell is not installed. Run: pwsh -Command 'Install-Module PnP.PowerShell -Scope CurrentUser'"
}
Import-Module PnP.PowerShell

$resolvedPackage = Resolve-Path -LiteralPath $PackagePath
$tenantHost = ([Uri]$AppCatalogUrl).Host                     # contoso.sharepoint.com
$tenantName = $tenantHost.Split('.')[0]                      # contoso
$userCacheDir = Join-Path $HOME ".config/sppkg-deploy"
$userCachePath = Join-Path $userCacheDir "$tenantName.clientid"
$projectCachePath = Join-Path $ProjectRoot "scripts/.local/entra-client-id"

$resolvedClientId = $ClientId
foreach ($candidate in @($env:ENTRAID_CLIENT_ID, $env:ENTRAID_APP_ID)) {
  if (-not $resolvedClientId -and $candidate) { $resolvedClientId = $candidate }
}
foreach ($path in @($projectCachePath, $userCachePath)) {
  if (-not $resolvedClientId -and (Test-Path -LiteralPath $path)) {
    $resolvedClientId = (Get-Content -LiteralPath $path -Raw).Trim()
  }
}

if (-not $resolvedClientId -and $BootstrapEntraApp) {
  Write-Host "Registering Entra app 'SPFx-Deploy-PnP' in $tenantName.onmicrosoft.com (sign in when prompted)..."
  $regArgs = @{
    ApplicationName               = "SPFx-Deploy-PnP"
    Tenant                        = "$tenantName.onmicrosoft.com"
    SkipCertCreation              = $true
    SharePointDelegatePermissions = "AllSites.FullControl"
  }
  # Browser sign-in by default (no code); device code only when asked for.
  if ($DeviceLogin) { $regArgs.DeviceLogin = $true } else { $regArgs.Interactive = $true }
  $reg = Register-PnPEntraIDApp @regArgs
  # If the consent step hangs after "App SPFx-Deploy-PnP with id <guid> created.", stop it and
  # write that <guid> to $userCachePath, then rerun without -BootstrapEntraApp.
  if ($reg -is [string]) { $resolvedClientId = $reg.Trim() }
  elseif ($reg.ClientId) { $resolvedClientId = [string]$reg.ClientId }
  elseif ($reg.AppId) { $resolvedClientId = [string]$reg.AppId }
  else { throw "Register-PnPEntraIDApp returned no ClientId: $($reg | Out-String)" }

  New-Item -ItemType Directory -Force -Path $userCacheDir | Out-Null
  Set-Content -LiteralPath $userCachePath -Value $resolvedClientId -NoNewline
  Write-Host "Cached ClientId at $userCachePath"
}

if (-not $resolvedClientId) {
  throw @"
No Entra app ClientId found (PnP.PowerShell 3.x requires one).
Either set ENTRAID_CLIENT_ID, pass -ClientId, put the id in $userCachePath,
or re-run once with -BootstrapEntraApp (deploy-sppkg deploy --bootstrap).
"@
}

Write-Host "Connecting to $AppCatalogUrl ..."
$connectArgs = @{ Url = $AppCatalogUrl; ClientId = $resolvedClientId }
if ($DeviceLogin) { $connectArgs.DeviceLogin = $true } else { $connectArgs.Interactive = $true }
# Reuse the cached token between runs when this PnP version supports it.
if ((Get-Command Connect-PnPOnline).Parameters.ContainsKey('PersistLogin')) { $connectArgs.PersistLogin = $true }
Connect-PnPOnline @connectArgs

Write-Host "Uploading and publishing $resolvedPackage ..."
$addArgs = @{
  Path      = $resolvedPackage.Path
  Scope     = "Tenant"
  Overwrite = $true
  Publish   = $true
}
if ($SkipFeatureDeployment) { $addArgs.SkipFeatureDeployment = $true }
$app = Add-PnPApp @addArgs

$deployed = Get-PnPApp -Identity $app.Id -Scope Tenant
Write-Host ""
Write-Host "SPPKG_DEPLOY_RESULT"
Write-Host ("  Title:             {0}" -f $deployed.Title)
Write-Host ("  Id:                {0}" -f $deployed.Id)
Write-Host ("  AppCatalogVersion: {0}" -f $deployed.AppCatalogVersion)
Write-Host ("  Deployed:          {0}" -f $deployed.Deployed)
