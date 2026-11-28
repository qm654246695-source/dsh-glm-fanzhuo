' Restart the group chat server detached (port 41300).
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd /c ""H:\GLM\group-chat\start.bat""", 0, False
Set sh = Nothing