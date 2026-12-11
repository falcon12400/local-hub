' Start local-hub in the background without any window (used by the scheduled task; double-click also works).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run "node """ & root & "\src\cli.mjs"" start", 0, False
