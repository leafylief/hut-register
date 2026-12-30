#!/bin/sh
mkdir -p out
adb shell wm size 1920x1200; adb shell wm density 240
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
for f in open after; do convert out/$f.png -resize 640x -quality 45 out/$f.jpg && echo "== pic $f" && base64 -w 0 out/$f.jpg && echo; done
exit 0
