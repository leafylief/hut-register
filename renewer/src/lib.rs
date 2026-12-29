//! Keeps Requiem on the iPad. A free Apple ID signs an app for 7 days, so this signs it again and
//! installs it over the top every few days. Nothing private is in this file: the Apple login is
//! typed in by hand once, and only the session Apple hands back is kept, in Windows' own
//! Credential Manager. The password is never saved.

use std::{
    fs,
    io::{Write, stdin, stdout},
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use chrono::{Local, Timelike};
use idevice::{
    pairing_file::PairingFile,
    provider::TcpProvider,
    usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection, UsbmuxdDevice},
};
use isideload::{
    anisette::{AnisetteDataGenerator, remote_v3::RemoteV3AnisetteProvider},
    auth::{
        apple_account::{AppToken, AppleAccount, TwoFactorCallbackParams, TwoFactorCallbackResponse},
        grandslam::GrandSlam,
    },
    dev::{certificates::DevelopmentCertificate, developer_session::DeveloperSession},
    sideload::{
        SideloaderBuilder, TeamSelection,
        builder::{ExtensionsBehavior, ExtensionsBehaviorSelection, MaxCertsBehavior},
    },
    util::{
        callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox},
        device::IdeviceInfo,
        keyring_storage::KeyringStorage,
        storage::SideloadingStorage,
    },
};
use rootcause::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::{net::TcpStream, sync::RwLock, time::timeout};

const SERVICE: &str = "Requiem Renewer";
const TASK: &str = "Requiem Renewer";
const LABEL: &str = "requiem-renewer";
const DAY: i64 = 86_400;
/// The port an iPad or iPhone answers on for a computer it already trusts.
const LOCKDOWN: u16 = 62078;

#[derive(Default, Serialize, Deserialize)]
struct State {
    udid: String,
    device: String,
    /// When Requiem last went on, in seconds.
    installed: i64,
    /// The iPad's last known address on the network.
    ip: Option<Ipv4Addr>,
    warned: i64,
}

fn folder() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").or_else(|_| std::env::var("HOME")).unwrap_or_else(|_| ".".into());
    let dir = PathBuf::from(base).join("Requiem Renewer");
    let _ = fs::create_dir_all(&dir);
    dir
}

fn load() -> State {
    fs::read_to_string(folder().join("state.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(state: &State) {
    if let Ok(text) = serde_json::to_string_pretty(state) {
        let _ = fs::write(folder().join("state.json"), text);
    }
}

fn say(text: &str) {
    println!("{text}");
    let path = folder().join("log.txt");
    // Start the log over once it gets long.
    if fs::metadata(&path).is_ok_and(|m| m.len() > 200_000) {
        let _ = fs::remove_file(&path);
    }
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{}  {text}", Local::now().format("%Y-%m-%d %H:%M"));
    }
}

fn ask(prompt: &str) -> String {
    print!("{prompt} ");
    let _ = stdout().flush();
    let mut line = String::new();
    let _ = stdin().read_line(&mut line);
    line.trim().to_string()
}

fn now() -> i64 {
    Local::now().timestamp()
}

// ---- finding the iPad ----

async fn listed() -> Result<Vec<UsbmuxdDevice>, Report> {
    let mut mux = UsbmuxdConnection::default().await.context("Apple Devices isn't running on this computer")?;
    Ok(mux.get_devices().await?)
}

/// The trust record from the first time the iPad was plugged in. Windows keeps its own copy; ours
/// is only so the iPad can still be reached when Apple's service isn't listing it.
async fn pairing(udid: &str) -> Result<PairingFile, Report> {
    let path = folder().join("pairing.plist");
    if let Ok(mut mux) = UsbmuxdConnection::default().await {
        if let Ok(record) = mux.get_pair_record(udid).await {
            if let Ok(bytes) = record.clone().serialize() {
                let _ = fs::write(&path, bytes);
            }
            return Ok(record);
        }
    }
    let bytes = fs::read(&path).context("This computer has no trust record for the iPad")?;
    Ok(PairingFile::from_bytes(&bytes)?)
}

async fn answers(ip: Ipv4Addr) -> bool {
    let addr = SocketAddr::new(IpAddr::V4(ip), LOCKDOWN);
    matches!(timeout(Duration::from_millis(1500), TcpStream::connect(addr)).await, Ok(Ok(_)))
}

fn own_address() -> Option<Ipv4Addr> {
    // Connecting a UDP socket sends nothing; it only tells us which address this computer uses.
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    }
}

/// Reaches the iPad straight at its network address, for when Windows doesn't list it. Any other
/// Apple device that answers is passed over, because only the iPad accepts this trust record.
async fn direct(state: &mut State) -> Result<TcpProvider, Report> {
    let record = pairing(&state.udid).await?;
    let mut tries: Vec<Ipv4Addr> = state.ip.into_iter().collect();
    if let Some(me) = own_address() {
        let [a, b, c, own] = me.octets();
        let mut checks = tokio::task::JoinSet::new();
        for last in (1..255u8).filter(|n| *n != own) {
            let ip = Ipv4Addr::new(a, b, c, last);
            checks.spawn(async move { answers(ip).await.then_some(ip) });
        }
        while let Some(found) = checks.join_next().await {
            if let Ok(Some(ip)) = found {
                if !tries.contains(&ip) {
                    tries.push(ip);
                }
            }
        }
    }
    for ip in tries {
        let provider = TcpProvider { addr: IpAddr::V4(ip), scope_id: None, pairing_file: record.clone(), label: LABEL.into() };
        if let Ok(Ok(info)) = timeout(Duration::from_secs(15), IdeviceInfo::from_device(&provider)).await {
            if info.udid == state.udid {
                state.ip = Some(ip);
                return Ok(provider);
            }
        }
    }
    bail!("The iPad didn't answer on Wi-Fi. It may be asleep, off, or on another network")
}

// ---- the Apple login ----

fn anisette() -> Result<RemoteV3AnisetteProvider, Report> {
    Ok(RemoteV3AnisetteProvider::default_provider()?.set_storage(Box::new(KeyringStorage::new(SERVICE.into()))))
}

async fn code(params: TwoFactorCallbackParams) -> Result<TwoFactorCallbackResponse, Report> {
    println!();
    if let Some(error) = &params.last_error {
        println!("Apple said: {error}");
    }
    for n in &params.numbers {
        println!("  To get it by text at {}, type p{}", n.number_with_dial_code, n.id);
    }
    if params.unknown || params.sms {
        println!("  To get it on your Apple devices, type d");
    }
    let answer = ask("Apple sent a 6 digit code. Type it here:");
    if answer.is_empty() {
        return Ok(TwoFactorCallbackResponse::Abort);
    }
    if let Some(id) = answer.strip_prefix('p').and_then(|n| n.parse().ok()) {
        return Ok(TwoFactorCallbackResponse::SendSms(id));
    }
    if answer == "d" {
        return Ok(TwoFactorCallbackResponse::SendToDevices);
    }
    Ok(TwoFactorCallbackResponse::SubmitCode(answer))
}

async fn sign_in() -> Result<(), Report> {
    println!("\nSign in with your Apple ID. This goes to Apple. The password isn't saved.");
    println!("The password shows while you type it, so you can check it before pressing Enter.\n");
    let last = KeyringStorage::new(SERVICE.into()).retrieve("email").ok().flatten().unwrap_or_default();
    let mut email = ask(&if last.is_empty() { "Apple ID email:".into() } else { format!("Apple ID email (just press Enter for {last}):") });
    if email.is_empty() {
        email = last;
    }
    // Kept before the password is checked, so a second try doesn't need the email again.
    let _ = KeyringStorage::new(SERVICE.into()).store("email", &email);
    let password = ask("Password:");
    // Wipe it off the screen, scrollback included.
    print!("\x1b[2J\x1b[3J\x1b[H");
    println!("Checking with Apple...");
    let mut account = AppleAccount::builder(&email).anisette_provider(anisette()?).login(&password, code).await?;
    drop(password);
    let session = DeveloperSession::from_account(&mut account).await?;
    let store = KeyringStorage::new(SERVICE.into());
    store.store("adsid", &session.adsid)?;
    store.store("token", &serde_json::to_string(&session.token)?)?;
    say("Signed in to Apple.");
    Ok(())
}

async fn session() -> Result<(DeveloperSession, String), Report> {
    let store = KeyringStorage::new(SERVICE.into());
    let (Some(adsid), Some(token), Some(email)) = (store.retrieve("adsid")?, store.retrieve("token")?, store.retrieve("email")?) else {
        bail!("Not signed in to Apple yet");
    };
    let token: AppToken = serde_json::from_str(&token)?;
    let generator = AnisetteDataGenerator::new(Arc::new(RwLock::new(anisette()?)));
    let client = GrandSlam::new(generator.get_client_info().await?, false, None).await?;
    let mut session = DeveloperSession::new(token, adsid, Arc::new(client), generator);
    // Ask Apple something small, so an expired login shows up here and not halfway through.
    use isideload::dev::teams::TeamsApi;
    session.list_teams().await.context("Apple wants you to sign in again")?;
    Ok((session, email))
}

// ---- loading Requiem ----

fn retire(certs: Vec<DevelopmentCertificate>) -> Result<Option<Vec<String>>, Report> {
    println!("\nApple only allows a couple of signing certificates, and they're all in use:");
    for cert in &certs {
        println!("  made by {}", cert.machine_name.as_deref().unwrap_or("an unnamed computer"));
    }
    println!("Retiring them stops other apps loaded this way (like SideStore) until they're reloaded.");
    println!("Requiem gets a new one right after this.");
    if !ask("Retire them and go on? (y/n)").eq_ignore_ascii_case("y") {
        return Ok(None);
    }
    Ok(Some(certs.into_iter().filter_map(|c| c.serial_number).collect()))
}

async fn install(state: &mut State, by_hand: bool, wifi_only: bool) -> Result<(), Report> {
    let ipa = std::env::current_exe()?.with_file_name("Requiem.ipa");
    if !ipa.exists() {
        bail!("Requiem.ipa isn't in the same folder as this program");
    }
    let (session, email) = session().await?;
    let certs: MaxCertsBehavior<MaxCertsCallbackBox> = if by_hand {
        MaxCertsBehavior::Prompt(Box::new(|list| Box::pin(async move { retire(list) })))
    } else {
        MaxCertsBehavior::Error
    };
    let mut loader = SideloaderBuilder::<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>::new(session, email)
        .team_selection(TeamSelection::First)
        .max_certs_behavior(certs)
        .extensions_behavior(ExtensionsBehaviorSelection::Fixed(ExtensionsBehavior::ReuseMain))
        .storage(Box::new(KeyringStorage::new(SERVICE.into())))
        .machine_name(SERVICE.into())
        .build();

    let mut devices = listed().await.unwrap_or_default();
    if !state.udid.is_empty() {
        devices.retain(|d| d.udid == state.udid);
    }
    // The cable first when it's in, then Wi-Fi.
    devices.sort_by_key(|d| d.connection_type != Connection::Usb);
    let progress = None::<fn(f32) -> std::future::Ready<()>>;
    let mut how = "";
    for device in &devices {
        let cable = device.connection_type == Connection::Usb;
        if cable && wifi_only {
            continue;
        }
        let provider = device.to_provider(UsbmuxdAddr::default(), LABEL);
        let Ok(Ok(info)) = timeout(Duration::from_secs(30), IdeviceInfo::from_device(&provider)).await else { continue };
        if state.udid.is_empty() {
            if !cable || !ask(&format!("Load Requiem on \"{}\"? (y/n)", info.name)).eq_ignore_ascii_case("y") {
                continue;
            }
            state.udid = info.udid.clone();
        }
        state.device = info.name.clone();
        let _ = pairing(&state.udid).await;
        say(&format!("Loading Requiem on {} {}...", info.name, if cable { "over the cable" } else { "over Wi-Fi" }));
        loader.install_app(&provider, ipa.clone(), progress, None).await?;
        how = if cable { "the cable" } else { "Wi-Fi" };
        break;
    }
    if how.is_empty() {
        if state.udid.is_empty() {
            bail!("No iPad found. The first time needs the cable, with the iPad unlocked");
        }
        let provider = direct(state).await?;
        say(&format!("Loading Requiem on {} over Wi-Fi, straight to its address...", state.device));
        loader.install_app(&provider, ipa, progress, None).await?;
        how = "Wi-Fi";
    }
    state.installed = now();
    save(state);
    say(&format!("Done. Requiem went on over {how} and is good for 7 days."));
    Ok(())
}

// ---- what each shortcut does ----

async fn check() -> Result<(), Report> {
    let mut state = load();
    match listed().await {
        Ok(devices) if devices.is_empty() => say("Windows doesn't list any iPad or iPhone right now."),
        Ok(devices) => {
            for d in devices {
                let how = match d.connection_type {
                    Connection::Usb => "cable",
                    Connection::Network(_) => "Wi-Fi",
                    _ => "unknown",
                };
                let provider = d.to_provider(UsbmuxdAddr::default(), LABEL);
                match timeout(Duration::from_secs(30), IdeviceInfo::from_device(&provider)).await {
                    Ok(Ok(i)) => say(&format!("Windows sees {} (iPadOS {}) by {how}, and it answers.", i.name, i.version)),
                    _ => say(&format!("Windows lists a device by {how}, but it isn't answering.")),
                }
                if state.udid.is_empty() && d.connection_type == Connection::Usb {
                    state.udid = d.udid.clone();
                    let _ = pairing(&state.udid).await;
                }
            }
        }
        Err(e) => say(&format!("Couldn't ask Windows: {e}")),
    }
    if state.udid.is_empty() {
        return Ok(());
    }
    match direct(&mut state).await {
        Ok(p) => say(&format!("The iPad also answers straight over Wi-Fi at {}.", p.addr)),
        Err(e) => say(&format!("Straight over Wi-Fi: {e}")),
    }
    if load().udid.is_empty() {
        // Only remember the address for an iPad Requiem was already loaded on.
        return Ok(());
    }
    save(&state);
    Ok(())
}

async fn by_hand(wifi_only: bool) -> Result<(), Report> {
    if session().await.is_err() {
        sign_in().await?;
    }
    install(&mut load(), true, wifi_only).await
}

/// Runs every hour. It loads Requiem early in the morning once the copy is 3 days old, so it never
/// closes the app during a show. A copy with 2 days left can also go on until 3 in the afternoon.
async fn automatic() -> Result<(), Report> {
    let mut state = load();
    if state.udid.is_empty() {
        return Ok(());
    }
    let age = now() - state.installed;
    let hour = Local::now().hour();
    let last_call = age >= 5 * DAY;
    if age < 3 * DAY || hour < 4 || hour >= if last_call { 15 } else { 8 } {
        return Ok(());
    }
    if let Err(e) = install(&mut state, false, false).await {
        say(&format!("Didn't load: {e}"));
        if last_call && now() - state.warned > DAY * 3 / 4 {
            state.warned = now();
            save(&state);
            let left = ((7 * DAY - age) / DAY).max(0);
            popup(&format!(
                "Requiem on the iPad has about {left} day(s) left and couldn't renew itself.\n\nOpen \"Load Requiem\" in the Requiem Renewer folder. The reason is in log.txt next to its settings:\n{}",
                folder().display()
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn popup(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONWARNING, MB_SETFOREGROUND, MessageBoxW};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    unsafe { MessageBoxW(std::ptr::null_mut(), wide(text).as_ptr(), wide("Requiem").as_ptr(), MB_ICONWARNING | MB_SETFOREGROUND) };
}

#[cfg(not(windows))]
fn popup(text: &str) {
    println!("{text}");
}

fn schedule(on: bool) -> Result<(), Report> {
    let mut command = std::process::Command::new("schtasks");
    if on {
        // Run from a copy next to the settings, so tidying up Downloads can't break it.
        let here = std::env::current_exe()?;
        for name in ["RequiemRenewerQuiet.exe", "Requiem.ipa"] {
            fs::copy(here.with_file_name(name), folder().join(name)).context(format!("Couldn't copy {name}"))?;
        }
        let quiet = folder().join("RequiemRenewerQuiet.exe");
        command.args(["/Create", "/F", "/SC", "HOURLY", "/TN", TASK, "/TR", &format!("\"{}\" auto", quiet.display())]);
    } else {
        command.args(["/Delete", "/F", "/TN", TASK]);
    }
    if !command.status()?.success() {
        bail!("Windows didn't accept the scheduled task");
    }
    say(if on { "Automatic reloading is on." } else { "Automatic reloading is off." });
    Ok(())
}

pub fn run(quiet: bool) {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = isideload::init();
    let word = std::env::args().nth(1).unwrap_or_default();
    let result = tokio::runtime::Runtime::new().expect("start").block_on(async {
        match word.as_str() {
            "auto" => automatic().await,
            "check" => check().await,
            "wifi" => by_hand(true).await,
            "on" => schedule(true),
            "off" => schedule(false),
            _ => by_hand(false).await,
        }
    });
    if let Err(e) = result {
        let text = e.to_string();
        if text.contains("-22406") {
            println!("\nApple says that password is wrong for this Apple ID. Nothing was changed on the iPad.");
        }
        say(&format!("Stopped: {text}"));
    }
    if !quiet {
        ask("\nPress Enter to close.");
    }
}
