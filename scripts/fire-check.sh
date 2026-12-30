#!/bin/sh
mkdir -p out
adb shell pm list packages | grep -c google.android.gms > out/google.txt
adb install -g Requiem.apk > out/install.txt 2>&1
adb shell settings put secure location_mode 3
adb logcat -c
adb shell monkey -p com.thehutwarehouse.register -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1
sleep 30
adb exec-out screencap -p > out/open.png
P=$(adb shell pidof com.thehutwarehouse.register | tr -d '\r')
echo "running as $P" > out/run.txt
adb forward tcp:9333 localabstract:webview_devtools_remote_$P
node scripts/fire-check.mjs > out/reader.txt 2>&1
adb exec-out screencap -p > out/after.png
adb shell pidof com.thehutwarehouse.register >> out/run.txt
adb logcat -d > out/log.txt
grep -E "FATAL|AndroidRuntime|GooglePlayServices|Terminal" out/log.txt | head -80 > out/short.txt
for f in google install run reader short; do echo "== $f"; cat out/$f.txt; done
pip install -q pillow > /dev/null 2>&1
for f in open after; do echo "== pic $f"; python3 -c "import sys,base64,io;from PIL import Image;i=Image.open('out/$f.png').convert('RGB');print(i.size);i.thumbnail((640,640));b=io.BytesIO();i.save(b,'JPEG',quality=45);print(base64.b64encode(b.getvalue()).decode())"; done
exit 0
