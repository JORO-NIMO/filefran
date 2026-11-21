<#
.SYNOPSIS
FileFran Remote Administration PowerShell Script for Windows
Can be run from any Windows PC anywhere in the world.

.EXAMPLE
.\scripts\filefran-admin.ps1 -Command status
.\scripts\filefran-admin.ps1 -Command backup
.\scripts\filefran-admin.ps1 -Command users
.\scripts\filefran-admin.ps1 -Command restart
#>

param (
    [Parameter(Mandatory=$false)]
    [string]$Command = "status",

    [Parameter(Mandatory=$false)]
    [string]$HostUrl = $env:FILEFRAN_HOST,

    [Parameter(Mandatory=$false)]
    [string]$AdminKey = $env:FILEFRAN_KEY
)

if (-not $HostUrl) { $HostUrl = "https://filefran.safespaceshub.com" }
if (-not $AdminKey) {
    Write-Host "Error: FILEFRAN_KEY environment variable or -AdminKey parameter is required." -ForegroundColor Red
    exit 1
}

$headers = @{
    "X-FileFran-Admin-Key" = $AdminKey
}

switch ($Command.ToLower()) {
    "status" {
        Write-Host "Fetching FileFran server status from $HostUrl..." -ForegroundColor Cyan
        $res = Invoke-RestMethod -Uri "$HostUrl/api/v1/admin/system/status" -Headers $headers -Method Get
        $res | ConvertTo-Json -Depth 5
    }
    "users" {
        Write-Host "Fetching registered developer accounts..." -ForegroundColor Cyan
        $res = Invoke-RestMethod -Uri "$HostUrl/api/v1/admin/accounts" -Headers $headers -Method Get
        $res.accounts | Format-Table -Property user_id, email, subscription_plan, credits_allocated, is_banned, status
    }
    "backup" {
        $timestamp = (Get-Date).ToString("yyyyMMdd_HHmmss")
        $outputFile = "filefran_backup_$timestamp.sqlite"
        Write-Host "Downloading database backup to $outputFile..." -ForegroundColor Yellow
        Invoke-WebRequest -Uri "$HostUrl/api/v1/admin/system/backup" -Headers $headers -OutFile $outputFile
        Write-Host "Backup saved: $outputFile" -ForegroundColor Green
    }
    "restart" {
        Write-Host "Triggering remote restart of FileFran service..." -ForegroundColor Red
        $res = Invoke-RestMethod -Uri "$HostUrl/api/v1/admin/system/restart" -Headers $headers -Method Post
        Write-Host $res.message -ForegroundColor Green
    }
    "clear-cache" {
        Write-Host "Clearing transform variants cache..." -ForegroundColor Yellow
        $res = Invoke-RestMethod -Uri "$HostUrl/api/v1/admin/system/clear-cache" -Headers $headers -Method Post
        Write-Host $res.message -ForegroundColor Green
    }
    "logs" {
        Write-Host "Fetching recent server security and activity logs..." -ForegroundColor Cyan
        $res = Invoke-RestMethod -Uri "$HostUrl/api/v1/admin/system/logs?lines=50" -Headers $headers -Method Get
        $res | ConvertTo-Json -Depth 4
    }
    default {
        Write-Host "Unknown command '$Command'. Valid commands: status, users, backup, restart, clear-cache, logs" -ForegroundColor Red
    }
}