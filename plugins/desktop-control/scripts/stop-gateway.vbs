' Emergency stop for desktop-gateway: blocks all AI desktop actions until resumed.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.Run "node """ & root & "\cli.mjs"" stop", 0, True
MsgBox "desktop-gateway stopped. All AI desktop actions are blocked. Run resume-gateway.vbs to resume.", 48, "desktop-gateway"
