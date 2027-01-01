Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = appDir
parentDir = fso.GetParentFolderName(appDir)
If fso.FolderExists(parentDir & "\data") Then
  dataDir = parentDir & "\data"
ElseIf fso.FolderExists("F:\NovelStudio\data") Then
  dataDir = "F:\NovelStudio\data"
ElseIf fso.DriveExists("D:") Then
  dataDir = "D:\NovelStudioData"
Else
  dataDir = appDir & "\data"
End If
If Not fso.FolderExists(dataDir) Then fso.CreateFolder(dataDir)
envCmd = "cmd /c ""set DATA_DIR=" & dataDir & "&& node """ & appDir & "\server.js"" >> """ & dataDir & "\server.log"" 2>&1"""
sh.Run envCmd, 0, False
WScript.Sleep 1800
sh.Run "http://127.0.0.1:3880", 1, False
