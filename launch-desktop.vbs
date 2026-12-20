Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "node """ & scriptDir & "\launch-desktop.mjs"""
WshShell.Run cmd, 0, False
