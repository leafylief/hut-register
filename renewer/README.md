# Requiem Renewer

Keeps Requiem on the iPad without the App Store or a paid Apple account. A regular Apple ID signs
an app for 7 days, so this Windows program signs it again and installs it over the top every few
days, over Wi-Fi.

- Uses [isideload](https://github.com/nab138/isideload), the library behind iLoader.
- The password is typed in once and never saved. The session Apple gives back is kept in Windows'
  Credential Manager.
- Automatic runs load between 4 and 8 in the morning once the copy is 3 days old, or until 3 in the
  afternoon once it's 5 days old, so it never closes the app during a show.
- Settings and the log are in `%LOCALAPPDATA%\Requiem Renewer`.
