// Small fixes to the Stripe card reader plugin, applied after every install (npm runs this by itself).
//  1. iPad: the reader's battery came through rounded down to a whole number, so anything under full read as 0%.
//  2. iPad: a new search for readers started with the list left over from the last search.
//  3. iPad: the location question came up in the middle of the first sale. It now comes up when the reader is looked for.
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
