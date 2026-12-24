' Start the shared HTTP desktop-gateway (127.0.0.1:8714) in the background, no window.
' If it is already running, the new copy exits by itself (port in use).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = root
sh.Run "node """ & root & "\src\http-server.mjs""", 0, False
