' Resume desktop-gateway after an emergency stop.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run "node """ & root & "\cli.mjs"" resume", 0, True
MsgBox "desktop-gateway resumed.", 64, "desktop-gateway"
