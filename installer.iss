; ============================================================
;  Inno Setup 安装包脚本 —— A股蜡烛图形态筛选
;  编译: ISCC.exe installer.iss  (需先安装 Inno Setup 6.x)
;  产物: Output\A股蜡烛图形态筛选_安装包.exe
;
;  说明:
;   1. 安装到 %LOCALAPPDATA%\Programs\，免管理员权限，避免 UAC 弹窗
;   2. 卸载默认保留用户数据（%APPDATA%\A股形态筛选），需清理时用 /CLEAN 参数
;   3. 自动升级时由 updater.exe 替换 {app} 目录，不走安装包流程
; ============================================================

#define AppName "A股蜡烛图形态筛选"
#define AppVersion "1.0.0"
#define AppPublisher "HZQ"
#define AppExeName "A股蜡烛图形态筛选.exe"

[Setup]
AppId={{7C4E9A21-3B6D-4F58-9E12-A5D8C3F0B771}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=Output
OutputBaseFilename={#AppName}_安装包
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
; 免管理员权限安装
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
; 仅 64 位 Win10/11
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\{#AppExeName}
; SetupIconFile 省略：使用 Inno Setup 默认图标，避免额外图标依赖
Uninstallable=yes
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "chinesesimp"; MessagesFile: "compiler:Default.isl"

[Files]
; 由 PyInstaller onedir 产出，整目录纳入
Source: "dist\{#AppName}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务:"

[Run]
Filename: "{app}\{#AppExeName}"; Description: "立即启动 {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 卸载时清理程序目录内的临时/更新残留（不含用户数据）
Type: filesandordirs; Name: "{app}\_internal\base_library.zip"

[Code]
function CmdLineParamExists(const Param: String): Boolean;
var
  i: Integer;
begin
  Result := False;
  for i := 1 to ParamCount do
  begin
    if CompareText(ParamStr(i), Param) = 0 then
    begin
      Result := True;
      Exit;
    end;
  end;
end;

// 卸载时可选清理用户数据：运行安装包并传 /CLEAN 参数
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    if WizardSilent or CmdLineParamExists('/CLEAN') then
    begin
      DataDir := ExpandConstant('{userappdata}\A股形态筛选');
      if DirExists(DataDir) then
        DelTree(DataDir, True, True, True);
    end;
  end;
end;
