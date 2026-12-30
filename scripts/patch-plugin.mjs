// Small fixes to the Stripe card reader plugin, applied after every install (npm runs this by itself).
//  1. iPad: the reader's battery came through rounded down to a whole number, so anything under full read as 0%.
//  2. iPad: a new search for readers started with the list left over from the last search.
//  3. iPad: the location question came up in the middle of the first sale. It now comes up when the reader is looked for.
//  4. Android: no Bluetooth on the device closed the app; Android 11 and older never switched Bluetooth on by itself.
//  5. Android: a search that failed (location off, Bluetooth off) never answered, and an empty list closed the app.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const f = 'node_modules/@capacitor-community/stripe-terminal/ios/Sources/StripeTerminalPlugin/StripeTerminal.swift';
if (!existsSync(f)) { console.log('patch-plugin: plugin not installed, skipped'); process.exit(0); }
let s = readFileSync(f, 'utf8'), n = 0;
const swap = (a, b, name) => { if (s.includes(b)) return; if (!s.includes(a)) return console.log('patch-plugin: could not find ' + name); s = s.replace(a, b); n++; };
swap('"batteryLevel": (reader.batteryLevel ?? 0).intValue,', '"batteryLevel": (reader.batteryLevel ?? 0).doubleValue,', 'battery');
swap('        self.locationId = call.getString("locationId")\n', '        self.locationId = call.getString("locationId")\n        self.discoveredReadersList = []\n', 'reader list');
swap('import StripeTerminal\n', 'import StripeTerminal\nimport CoreLocation\n', 'location import');
swap('    @objc public func initialize(_ call: CAPPluginCall) {\n', '    let locationAsker = CLLocationManager()\n\n    @objc public func initialize(_ call: CAPPluginCall) {\n', 'location asker');
swap('        self.discoveredReadersList = []\n', '        self.discoveredReadersList = []\n        if self.locationAsker.authorizationStatus == .notDetermined { DispatchQueue.main.async { self.locationAsker.requestWhenInUseAuthorization() } }\n', 'location ask');
writeFileSync(f, s);
console.log(`patch-plugin: ${n} fix${n === 1 ? '' : 'es'} applied`);
const k = 'node_modules/@capacitor-community/stripe-terminal/android/src/main/java/com/getcapacitor/community/stripe/terminal/StripeTerminal.kt';
if (existsSync(k)) {
  s = readFileSync(k, 'utf8'); n = 0;
  swap('if (!bluetooth.isEnabled) {\n            if (ActivityCompat', 'if (bluetooth != null && !bluetooth.isEnabled) {\n            if (android.os.Build.VERSION.SDK_INT < 31 || ActivityCompat', 'bluetooth on');
  swap('Log.d(logTag, readers[0].serialNumber.toString())\n', 'if (readers.isEmpty()) return\n                        found = true\n', 'empty list');
  swap('        val token = DiscoveryToken()\n', '        var found = false\n        val token = DiscoveryToken()\n', 'found flag');
  swap('                        Log.d(logTag, e.localizedMessage)\n                    }\n                }\n            )\n    }\n', '                        if (!found) call.reject(e.errorMessage)\n                    }\n                }\n            )\n    }\n', 'search failed');
  writeFileSync(k, s);
  console.log(`patch-plugin: ${n} Android fix${n === 1 ? '' : 'es'} applied`);
}
