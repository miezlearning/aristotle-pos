#ifndef AppVersion
  #define AppVersion "1.2.110"
#endif
#ifndef DistDir
  #define DistDir "..\..\\dist-windows"
#endif

[Setup]
AppId={{E9C41E3A-6B7F-4D2B-9A4C-2A7E1C4B8F10}
AppName=Aristotle POS
AppVersion={#AppVersion}
AppVerName=Aristotle POS v{#AppVersion}
AppPublisher=Aristotle POS
AppPublisherURL=https://github.com/miezlearning/aristotle-pos
DefaultDirName={autopf}\Aristotle POS
DefaultGroupName=Aristotle POS
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
AllowNoIcons=yes
OutputDir={#DistDir}
OutputBaseFilename=Aristotle-POS-Setup-x86
SetupIconFile=..\app.ico
UninstallDisplayIcon={app}\Aristotle-POS-Windows-x86.exe
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x86compatible
ArchitecturesInstallIn64BitMode=x86compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Buat ikon di Desktop"; GroupDescription: "Pintasan:"; Flags: checkedonce

[Files]
Source: "{#DistDir}\Aristotle-POS-Windows-x86.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Aristotle POS"; Filename: "{app}\Aristotle-POS-Windows-x86.exe"; IconFilename: "{app}\Aristotle-POS-Windows-x86.exe"
Name: "{group}\Hapus Aristotle POS"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Aristotle POS"; Filename: "{app}\Aristotle-POS-Windows-x86.exe"; IconFilename: "{app}\Aristotle-POS-Windows-x86.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\Aristotle-POS-Windows-x86.exe"; Description: "Buka Aristotle POS sekarang"; Flags: nowait postinstall skipifsilent
