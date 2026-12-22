# Run after helper:build on an interactive Windows desktop.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ObservationFixture {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint current, uint foreground, bool attach);

    public static void Focus(IntPtr hwnd) {
        uint current = GetCurrentThreadId();
        uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero);
        bool attached = foreground != current && AttachThreadInput(current, foreground, true);
        try { SetForegroundWindow(hwnd); }
        finally { if (attached) AttachThreadInput(current, foreground, false); }
    }
}
'@

$form = New-Object Windows.Forms.Form
$form.Text = 'WhisperGod edit observation test'
$form.TopMost = $true
$field = New-Object Windows.Forms.TextBox
$field.Multiline = $true
$field.MaxLength = 200000
$field.Dock = 'Fill'
$form.Controls.Add($field)
$process = New-Object Diagnostics.ProcessStartInfo
$process.FileName = Join-Path $PSScriptRoot 'bin/Debug/net10.0-windows/WhisperGodHelper.exe'
$process.UseShellExecute = $false
$process.CreateNoWindow = $true
$process.RedirectStandardInput = $true
$process.RedirectStandardOutput = $true

function Wait-ForLine([scriptblock]$predicate) {
    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    while ($elapsed.ElapsedMilliseconds -lt 8000) {
        [Windows.Forms.Application]::DoEvents()
        if (!$script:read.IsCompleted) {
            Start-Sleep -Milliseconds 10
            continue
        }
        $line = $script:read.GetAwaiter().GetResult()
        if ($null -eq $line) { throw 'Helper exited' }
        $script:read = $helper.StandardOutput.ReadLineAsync()
        $message = ConvertFrom-Json $line
        if ($message.event -eq 'updateEditedText') { $script:events += $message }
        if ($message | Where-Object $predicate) { return $message }
    }
    throw 'Timed out waiting for the helper'
}

function Invoke-Helper($method, $params = @{}) {
    $id = ++$script:requestId
    $helper.StandardInput.WriteLine((@{ id = $id; method = $method; params = $params } | ConvertTo-Json -Compress))
    $reply = Wait-ForLine { $_.id -eq $id }
    if ($reply.error) { throw $reply.error.message }
    return $reply.result
}

function Assert-Flushed($pasteId, $expected, $text, $reason, [switch]$AlreadyObserving) {
    if (!$AlreadyObserving) {
        Invoke-Helper startEditObservation @{ pasteId = $pasteId; expectedText = $expected; windowMs = 60000 } | Out-Null
    }
    Invoke-Helper flushEditObservation | Out-Null
    $matched = @($script:events | Where-Object { $_.pasteId -eq $pasteId })
    if ($matched.Count -ne 1 -or $matched[0].editedText -cne $text -or $matched[0].endReason -ne $reason) {
        throw "Unexpected terminal event for ${pasteId}: $($matched | ConvertTo-Json -Compress)"
    }
    Invoke-Helper flushEditObservation | Out-Null
    if (@($script:events | Where-Object { $_.pasteId -eq $pasteId }).Count -ne 1) {
        throw "Duplicate terminal event for $pasteId"
    }
    $matched[0] | ConvertTo-Json -Compress
}

$helper = $null
try {
    $form.Show()
    [ObservationFixture]::Focus($form.Handle)
    $field.Focus() | Out-Null
    [Windows.Forms.Application]::DoEvents()
    if ([ObservationFixture]::GetForegroundWindow() -ne $form.Handle) { throw 'Test fixture must own foreground focus' }

    $helper = [Diagnostics.Process]::Start($process)
    $script:read = $helper.StandardOutput.ReadLineAsync()
    $script:requestId = 0
    $script:events = @()
    Wait-ForLine { $_.event -eq 'ready' } | Out-Null

    $before = 'Today I watched Pydpy again.'
    $after = 'Today I watched PewDiePie again.'
    $prefix = ('prior context ' * 1500) + 'A distinct prefix. '
    foreach ($scenario in @(
        @{ id = 'pre-anchor'; prefix = ''; corrected = $after },
        @{ id = 'long-field'; prefix = $prefix; corrected = $after },
        @{ id = 'unchanged'; prefix = ''; corrected = $before }
    )) {
        $field.Text = $scenario.prefix
        $field.SelectionStart = $field.TextLength
        $paste = Invoke-Helper pasteText @{ pasteId = $scenario.id; text = $before; restoreClipboard = $true }
        if (!$paste.verified -or $field.Text -cne ($scenario.prefix + $before)) {
            throw "Actual paste failed for $($scenario.id)"
        }
        $field.Text = $scenario.prefix + $scenario.corrected
        Assert-Flushed $scenario.id $before $scenario.corrected 'next_dictation_started'
    }

    $field.Clear()
    $paste = Invoke-Helper pasteText @{ pasteId = 'active-flush'; text = $before; restoreClipboard = $true }
    if (!$paste.verified) { throw 'Actual paste failed for active flush' }
    Invoke-Helper startEditObservation @{ pasteId = 'active-flush'; expectedText = $before; windowMs = 60000; pollMs = 60000 } | Out-Null
    $field.Text = $after
    Assert-Flushed 'active-flush' $before $after 'next_dictation_started' -AlreadyObserving

    $field.Text = $before
    $field.ReadOnly = $true
    $paste = Invoke-Helper pasteText @{ pasteId = 'old-copy-only'; text = $before; restoreClipboard = $true }
    if ($paste.verified -or $field.Text -cne $before) {
        throw 'A pre-existing copy must not pass paste verification'
    }
    Assert-Flushed 'old-copy-only' $before $null 'dictated_text_not_found'

    $field.ReadOnly = $false
    $field.Text = $before + ' '
    $field.SelectionStart = $field.TextLength
    $paste = Invoke-Helper pasteText @{ pasteId = 'second-copy'; text = $before; restoreClipboard = $true }
    if (!$paste.verified -or $field.Text -cne ($before + ' ' + $before)) {
        throw 'The new copy must pass paste verification'
    }
    Assert-Flushed 'second-copy' $before $null 'dictated_text_not_found'

    $emoji = [char]::ConvertFromUtf32(0x1F600)
    foreach ($scenario in @(
        @{ id = 'surrogate-at-cap'; text = ('x' * 127999) + $emoji + 'z' },
        @{ id = 'unpaired-surrogate'; text = 'x' + [char]0xD83D + 'z' }
    )) {
        $field.Text = $scenario.text
        $field.SelectionStart = 0
        $paste = Invoke-Helper pasteText @{ pasteId = $scenario.id; text = $before; restoreClipboard = $true }
        if (!$paste.verified -or $field.Text -cne ($before + $scenario.text)) {
            throw "Actual paste failed for $($scenario.id)"
        }
        Assert-Flushed $scenario.id $before $before 'next_dictation_started'
    }

    $field.Text = 'Unrelated text that must not be learned.'
    Assert-Flushed 'no-verified-anchor' $before $null 'anchor_mismatch'
} finally {
    if ($null -ne $helper) {
        $helper.StandardInput.Close()
        if (!$helper.WaitForExit(3000)) { $helper.Kill() }
        $helper.Dispose()
    }
    $form.Dispose()
}
