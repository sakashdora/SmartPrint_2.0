; SmartPrint Windows Shop Connector Installer (Inno Setup 6)
; Per-user, zero-UAC install with pre-bundled Node.js + SumatraPDF, System Tray companion,
; smartprint://pair protocol handler, and clean background auto-start.

#ifndef AppVersion
  #define AppVersion "3.2.0"
#endif
#ifndef StageDir
  #define StageDir "..\dist\connector-stage"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif

[Setup]
AppId={{8F64D4A2-3B9C-4E12-A52C-2D9E5F441001}
AppName=SmartPrint Shop Connector
AppVersion={#AppVersion}
AppPublisher=SmartPrint
AppPublisherURL=https://smartprint-2-0.onrender.com
DefaultDirName={localappdata}\Programs\SmartPrintConnector
DefaultGroupName=SmartPrint Shop Connector
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=SmartPrint-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\runtime\node.exe

[Tasks]
Name: "autostart"; Description: "Start SmartPrint Connector automatically when Windows starts"; Flags: checkedonce

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\SmartPrint Connector"; Filename: "wscript.exe"; Parameters: """{app}\connector\silent-launcher.vbs"""
Name: "{group}\View Connector Log"; Filename: "notepad.exe"; Parameters: """{localappdata}\SmartPrintConnector\connector.log"""
Name: "{group}\Uninstall SmartPrint Connector"; Filename: "{uninstallexe}"

[Registry]
Root: HKCU; Subkey: "Software\Classes\smartprint"; ValueType: string; ValueName: ""; ValueData: "URL:SmartPrint Link Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\smartprint"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\smartprint\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\smartprint-link.cmd"" ""%1"""
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "SmartPrintConnector"; ValueData: "wscript.exe ""{app}\connector\silent-launcher.vbs"""; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\scripts\install-connector-task.ps1"""; Flags: runhidden nowait skipifdoesntexist; Tasks: autostart
Filename: "wscript.exe"; Parameters: """{app}\connector\silent-launcher.vbs"""; Description: "Start SmartPrint Connector in background"; Flags: nowait postinstall skipifsilent
Filename: "wscript.exe"; Parameters: """{app}\connector\silent-launcher.vbs"""; Flags: runhidden nowait

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""Get-CimInstance Win32_Process -Filter \""Name='node.exe'\"" | Where-Object {{ $_.CommandLine -like '*connector*index.js*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}; Unregister-ScheduledTask -TaskName 'SmartPrintConnector' -Confirm:$false -ErrorAction SilentlyContinue"""; Flags: runhidden; RunOnceId: "StopSmartPrintConnector"
