' SmartPrint Silent Background Connector Launcher
' Runs the Node.js connector completely hidden in the background so closing CMD never stops printing
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(scriptDir)
WshShell.CurrentDirectory = repoDir

' Resolve node.exe robustly (PATH first, then standard Windows install paths)
nodeExe = "node.exe"
localNode = WshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\nodejs\node.exe"
progNode = WshShell.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe"
progX86Node = WshShell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\nodejs\node.exe"

If WshShell.Run("cmd.exe /c where node.exe >nul 2>nul", 0, True) <> 0 Then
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
