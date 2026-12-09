; Inno Setup 6/7 — установщик Lumo (без прав администратора, в профиль пользователя)
#define AppName "Lumo"
; Версию передаёт build.ps1 (/DAppVersion=…) из package.json; значение ниже — для ручной сборки
#ifndef AppVersion
  #define AppVersion "1.3.0"
#endif
#define AppExe "Lumo.exe"
#define AppSrc "..\dist\electron\Lumo-win32-x64"

[Setup]
AppId={{AFCF1912-A7A5-468F-BCCC-D76E0B37AF20}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=Lumo
DefaultDirName={localappdata}\Programs\Lumo
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=Lumo-Setup-{#AppVersion}
SetupIconFile=..\build\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
VersionInfoVersion={#AppVersion}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; при обновлении поверх запущенной программы — закрыть её
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#AppSrc}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion

[InstallDelete]
; при обновлении убираем старые файлы Electron, чтобы не копился мусор
Type: filesandordirs; Name: "{app}\locales"
Type: filesandordirs; Name: "{app}\resources"

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{group}\{cm:UninstallProgram,{#AppName}}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent
Filename: "{app}\{#AppExe}"; Flags: nowait skipifnotsilent

[UninstallDelete]
; настройки пользователя (%AppData%\Nova Capture или %AppData%\Lumo) намеренно не удаляются
Type: filesandordirs; Name: "{app}"

[Code]
// Программа раньше называлась Nova Capture — тихо удаляем старую версию (настройки сохраняются)
const
  OldKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{0549564D-2261-45A1-A1A5-62D533FD77A9}_is1';

procedure CurStepChanged(CurStep: TSetupStep);
var
  Cmd: String;
  Code: Integer;
begin
  if CurStep = ssInstall then
    if RegQueryStringValue(HKCU, OldKey, 'UninstallString', Cmd) then
      Exec(RemoveQuotes(Cmd), '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;
