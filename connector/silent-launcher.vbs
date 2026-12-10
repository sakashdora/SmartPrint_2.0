' SmartPrint Silent Background Connector Launcher
' Runs the Node.js connector completely hidden in the background so closing CMD never stops printing
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(scriptDir)
WshShell.CurrentDirectory = repoDir

' Resolve node.exe robustly (bundled runtime first, then PATH, then standard Windows install paths)
bundledNode = repoDir & "\runtime\node.exe"
nodeExe = "node.exe"
localNode = WshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\nodejs\node.exe"
progNode = WshShell.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
progX86Node = WshShell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\nodejs\node.exe"

If fso.FileExists(bundledNode) Then
  nodeExe = """" & bundledNode & """"
ElseIf WshShell.Run("cmd.exe /c where node.exe >nul 2>nul", 0, True) <> 0 Then
  If fso.FileExists(progNode) Then
    nodeExe = """" & progNode & """"
  ElseIf fso.FileExists(localNode) Then
    nodeExe = """" & localNode & """"
  ElseIf fso.FileExists(progX86Node) Then
    nodeExe = """" & progX86Node & """"
  End If
End If

command = nodeExe & " """ & scriptDir & "\index.js"""
WshShell.Run command, 0, False

' Launch System Tray companion silently if present (mutex-guarded against duplicates)
trayScript = scriptDir & "\tray.ps1"
If fso.FileExists(trayScript) Then
  trayCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & trayScript & """"
  WshShell.Run trayCmd, 0, False
End If
