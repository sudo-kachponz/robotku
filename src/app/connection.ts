// src/app/connection.ts
//
// Connection use-cases. UI calls these; they orchestrate the transport, the app
// store, the command_runner and telemetry. UI never touches a concrete transport
// directly — only this controller and the RobotTransport interface.

import {
  createTransport,
  setWsUrl,
  setRelayTarget,
  getRelayTarget,
  RelayTransport,
  type ConnState,
  type RobotInfo,
  type TransportKind,
} from '../transport';
import {
  setWifiLine,
  setRelayLine,
  otaUpdateLine,
  helloLine,
  robotInfoFromHelloAck,
  RELAY_ID_RE,
  normalizeRobotPassword,
  RELAY_CLOSE,
} from '../domain/protocol';
import {
  setActiveTransport as storeSetTransport,
  setConnState,
  setRobotInfo,
  getState,
} from './store';
import { setActiveTransport as runnerSetTransport } from '../command_runner';
import { showToast } from '../ui/toast';

type TelemetryCb = (msg: any) => void;
const telemetryCbs = new Set<TelemetryCb>();

/**
 * Subscribe to telemetry frames. Returns an unsubscribe. Multiple subscribers
 * coexist (the Serial Monitor and telemetryCache both listen) — previously a
 * second subscriber silently replaced the first.
 */
export function onTelemetry(cb: TelemetryCb): () => void {
  telemetryCbs.add(cb);
  return () => {
    telemetryCbs.delete(cb);
  };
}

/** Fan a telemetry frame out to every subscriber (used by the active transport). */
export function dispatchTelemetry(msg: any): void {
  for (const cb of telemetryCbs) cb(msg);
}

// ── Saved link (survives reload / new tab) ──────────────────────────────────
// The connection used to live ONLY in this tab's memory: a reload, a new tab or
// opening /ai-labs by URL started with transport = null, so every command was
// silently dropped and Fira spoke from the laptop. We remember the last relay link
// and resume it on app start (relay needs no user gesture, unlike BLE/Serial).
const LINK_KEY = 'robotku.lastLink';
type SavedLink = { kind: 'relay'; id: string; token?: string };

function saveLink(link: SavedLink | null): void {
  try {
    if (typeof window === 'undefined') return;
    if (link) window.localStorage.setItem(LINK_KEY, JSON.stringify(link));
    else window.localStorage.removeItem(LINK_KEY);
  } catch {
    /* private mode / storage full — resume is best-effort */
  }
}

/** The last relay link this browser used, if any. */
export function getSavedLink(): SavedLink | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(LINK_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as SavedLink;
    return v && v.kind === 'relay' && RELAY_ID_RE.test(v.id) ? v : null;
  } catch {
    return null;
  }
}

let resumeTried = false;
/**
 * Called once on app start (_app.tsx): reconnect the saved relay link quietly.
 * The relay lets the newest controller take over, so opening AI Labs in a new tab
 * moves the robot to that tab instead of failing with "dikendalikan pengguna lain".
 */
export async function resumeSavedLink(): Promise<void> {
  if (resumeTried) return;
  resumeTried = true;
  const saved = getSavedLink();
  if (!saved || getState().transport) return;
  setRelayTarget({ id: saved.id, token: saved.token });
  await connect('relay', true).catch(() => {
    /* scheduleReconnect() already handles retry/backoff */
  });
}

// ── Persistent-connection state ──────────────────────────────────────────────
// Once connected, the link must survive page navigation and transient drops — only
// an explicit user disconnect ends it. Serial reuses getPorts(); BLE reuses
// getDevices() (see BleTransport), so both reconnect with NO user gesture.
let lastKind: TransportKind | null = null;
let userDisconnected = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
// Show the "menyambung ulang…" toast once per drop episode, not once per retry —
// a BLE reconnect can take several GATT-error attempts and the spam is alarming.
let reconnectToastShown = false;
const MAX_RECONNECT = 30;

function clearReconnect(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// Last relay close code, used to decide reconnect policy
let lastRelayCloseCode: number | undefined;

/** Schedule a silent reconnect after an UNEXPECTED drop (never after a user disconnect). */
function scheduleReconnect(): void {
  if (userDisconnected || lastKind == null) return;
  const st = getState();
  if (st.connState === 'connected' || st.connState === 'connecting') return;
  if (reconnectAttempts >= MAX_RECONNECT) return;

  // Relay: only retry on codes that make sense (4404 offline, 4410 robot dropped, network error)
  if (lastKind === 'relay' && lastRelayCloseCode) {
    const info = RELAY_CLOSE[lastRelayCloseCode];
    if (info && info.retry === 'no') return; // 4400, 4403, 4408, 4409, 4429 — don't retry
  }

  clearReconnect();
  // First retry waits ~1.5s: after a BLE drop the ESP32 needs ~1s to free the old
  // link before it re-advertises, so reconnecting sooner just hits "GATT Error Unknown".
  // Relay uses longer backoff (3, 6, 12s) to avoid IP rate limiting.
  const baseDelay = lastKind === 'relay' ? 3000 : 1500;
  const step = lastKind === 'relay' ? 3000 : 600;
  const maxDelay = lastKind === 'relay' ? 12000 : 6000;
  const delay = Math.min(baseDelay + reconnectAttempts * step, maxDelay);
  reconnectTimer = setTimeout(() => {
    reconnectAttempts += 1;
    connect(lastKind!, true).catch(() => scheduleReconnect());
  }, delay);
}

/** Tear down the active transport WITHOUT marking it a user disconnect. */
async function teardown(): Promise<void> {
  const { transport } = getState();
  if (!transport) return;
  await transport.disconnect().catch(() => {});
  runnerSetTransport(null);
  storeSetTransport(null);
}

/** Connect via the chosen transport, run the handshake, publish to the store. */
export async function connect(kind: TransportKind, isReconnect = false): Promise<RobotInfo> {
  clearReconnect();
  // A connect the user started themselves (not autoConnect / a reconnect) decides
  // whether serial may be reopened by itself on the next visit.
  if (!isReconnect && !autoConnecting) setSerialAuto(kind === 'serial');
  if (!isReconnect) {
    userDisconnected = false;
    reconnectAttempts = 0;
    reconnectToastShown = false;
  }
  lastKind = kind;
  await teardown();

  const transport = createTransport(kind);

  transport.onState((s: ConnState) => {
    setConnState(s);
    if (s === 'connected') {
      reconnectAttempts = 0;
      reconnectToastShown = false;
      lastRelayCloseCode = undefined;
    } else if (s === 'error') {
      runnerSetTransport(null);
      if (!userDisconnected) {
        if (!reconnectToastShown) {
          showToast('Koneksi terputus — menyambung ulang…', 'warn');
          reconnectToastShown = true;
        }
        scheduleReconnect();
      }
    } else if (s === 'disconnected') {
      // Capture relay close code for reconnect policy
      if (transport instanceof RelayTransport) {
        lastRelayCloseCode = transport.lastCloseCode;
      }
      runnerSetTransport(null);
      storeSetTransport(null);
      if (!userDisconnected) {
        // Relay: show the specific close reason
        if (lastKind === 'relay' && lastRelayCloseCode && RELAY_CLOSE[lastRelayCloseCode]) {
          if (!reconnectToastShown) {
            showToast(RELAY_CLOSE[lastRelayCloseCode].message, 'warn');
            reconnectToastShown = true;
          }
        }
        scheduleReconnect();
      }
    }
  });

  transport.onTelemetry((msg) => {
    // A re-HELLO (after the robot rebooted) refreshes board info + capabilities.
    if ((msg as { command?: string }).command === 'HELLO_ACK' && getState().transport === transport) {
      setRobotInfo(robotInfoFromHelloAck(msg));
    }
    dispatchTelemetry(msg);
  });

  if (transport instanceof RelayTransport) {
    transport.onRelayEvent((ev) => {
      if (getState().transport !== transport) return;
      if (ev === 'robot_offline') {
        showToast('Robot sedang menyambung ulang ke internet…', 'warn');
      } else if (ev === 'robot_reconnected') {
        showToast('Robot online lagi', 'success');
        // The robot rebooted: re-arm its watchdog and refresh capabilities.
        void transport.sendLine(helloLine()).catch(() => {});
      }
    });
  }

  storeSetTransport(transport);

  try {
    const info = await transport.connect();
    runnerSetTransport(transport);
    setRobotInfo(info);
    if (kind === 'relay') {
      const { id, token } = getRelayTarget();
      saveLink({ kind: 'relay', id, ...(token ? { token } : {}) });
    }
    setConnState('connected');
    reconnectAttempts = 0;
    lastRelayCloseCode = undefined;
    if (!isReconnect) showToast(`Connected · ${info.board} · fw ${info.fwVersion}`, 'success');
    return info;
  } catch (err) {
    // Capture relay close code for reconnect policy
    if (transport instanceof RelayTransport) {
      lastRelayCloseCode = transport.lastCloseCode;
    }
    runnerSetTransport(null);
    storeSetTransport(null);
    setConnState('disconnected');
    const message = err instanceof Error ? err.message : String(err);
    // A user cancelling the picker throws a NotFoundError — keep that quiet-ish and
    // don't retry (they chose not to pick a device).
    if (/cancel|NotFound|no device selected/i.test(message)) {
      if (!isReconnect) showToast('No device selected.', 'info');
    } else {
      // GATT errors are transient (board mid-cleanup / busy) — don't scare the user with
      // "GATT Error Unknown"; just say we're retrying, and only once per episode.
      const friendly = /GATT/i.test(message)
        ? 'Bluetooth sibuk — mencoba menyambung lagi…'
        : `Gagal menyambung: ${message}`;
      if (!isReconnect && !reconnectToastShown) {
        showToast(friendly, 'warn');
        reconnectToastShown = true;
      }
      scheduleReconnect(); // transient failure (board booting/out of range) → keep trying
    }
    throw err;
  }
}

/**
 * Provision WiFi on the robot over the CURRENT link (BLE/Serial). The robot joins the
 * STA and emits WIFI_STATUS{connected,ip,wsPort} once up — the UI listens for that to
 * learn the IP, then calls connectWifi().
 */
export async function provisionWifi(ssid: string, pass: string): Promise<void> {
  const { transport } = getState();
  if (!transport) throw new Error('Sambungkan dulu lewat Bluetooth/USB sebelum kirim WiFi.');
  if (transport.kind === 'relay') throw new Error('SET_WIFI tidak bisa lewat relay. Gunakan USB Serial.');
  await transport.sendLine(setWifiLine(ssid, pass));
}

const RELAY_HTTP =
  (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_RELAY_HTTP_URL) ||
  'https://robotku-relay.hubrobotku.workers.dev';

/**
 * Log in with the hardware password from the card inside the robot box. The relay
 * server looks it up (Postgres) and returns the robot's relay code, its robot token
 * (for SET_RELAY) and a controller token for the relay socket.
 */
export async function loginRelay(password: string): Promise<{ id: string; secret: string; token: string }> {
  if (!normalizeRobotPassword(password)) {
    throw new Error('Password robot berbentuk XXXX-XXXX-XXXX-XXXX (ada di kartu dalam box).');
  }
  let res: Response;
  try {
    res = await fetch(`${RELAY_HTTP}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password.trim() }),
    });
  } catch {
    throw new Error('Server relay tidak bisa dihubungi. Cek internet lalu coba lagi.');
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string; secret?: string; token?: string; message?: string };
  if (!res.ok || !data.id || !data.secret || !data.token) {
    throw new Error(data.message || 'Login robot gagal.');
  }
  return { id: data.id, secret: data.secret, token: data.token };
}

/**
 * Setup wizard: log in with the box password, then send SET_RELAY to the board over
 * the CURRENT link (BLE/USB). Returns the relay code. Same password -> same code.
 */
export async function provisionRelay(password: string): Promise<string> {
  const { transport } = getState();
  if (!transport) throw new Error('Sambungkan dulu lewat Bluetooth/USB.');
  const { id, secret } = await loginRelay(password);
  await transport.sendLine(setRelayLine(id, secret));
  return id;
}

/** Connect to the robot over WiFi (WebSocket). `host` is an IP or mDNS name (robotku.local). */
export async function connectWifi(host: string): Promise<RobotInfo> {
  const clean = host.trim().replace(/^wss?:\/\//, '').replace(/:\d+$/, '');
  setWsUrl(`ws://${clean}:81`);
  return connect('ws');
}

/**
 * Connect through the relay. `input` is the hardware password (preferred: logs in and
 * gets a controller token) or, for older setups, the bare 6-char robot code.
 */
export async function connectRelay(input: string, relayUrl?: string): Promise<RobotInfo> {
  if (normalizeRobotPassword(input)) {
    const { id, token } = await loginRelay(input);
    setRelayTarget({ id, token, ...(relayUrl ? { url: relayUrl } : {}) });
  } else {
    const id = input.toUpperCase().replace(/\s/g, '');
    if (!RELAY_ID_RE.test(id)) {
      throw new Error('Masukkan password robot (XXXX-XXXX-XXXX-XXXX) atau kode robot 6 karakter.');
    }
    setRelayTarget({ id, ...(relayUrl ? { url: relayUrl } : {}) });
  }
  lastRelayCloseCode = undefined;
  return connect('relay');
}

export interface OtaManifest {
  version: string;
  url: string;
  notes?: string;
}

/** Latest firmware manifest hosted on the same origin (public/firmware/ota.json). */
export async function fetchOtaManifest(): Promise<OtaManifest | null> {
  try {
    const res = await fetch('/firmware/ota.json', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as OtaManifest;
  } catch {
    return null;
  }
}

/**
 * Kick off an OTA firmware update: the robot downloads the .bin from `url` itself over
 * WiFi (no browser mixed-content). Needs an active link (BLE/Serial/WS) + robot on WiFi.
 * The caller watches OTA_PROGRESS / OTA_OK / OTA_FAIL via onTelemetry.
 */
export async function startOtaUpdate(url: string, version: string): Promise<void> {
  const { transport } = getState();
  if (!transport) throw new Error('Sambungkan robot dulu (BLE/USB) sebelum update.');
  await transport.sendLine(otaUpdateLine(url, version));
}

let autoConnecting = false;

// Only reopen serial by itself when the user's own last choice was serial: a port
// granted once (getPorts()) used to grab the robot over USB on every visit, even for
// users who connect over Bluetooth/relay.
const SERIAL_AUTO_KEY = 'robotku.serialAuto';
function setSerialAuto(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(SERIAL_AUTO_KEY, '1');
    else window.localStorage.removeItem(SERIAL_AUTO_KEY);
  } catch {
    /* private mode — auto-connect just stays off */
  }
}
function serialAutoAllowed(): boolean {
  try {
    return window.localStorage.getItem(SERIAL_AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Auto-reconnect on page load with NO click: if the user already granted a serial
 * port before (navigator.serial.getPorts()), reopen it and run the handshake.
 * getPorts() needs no user gesture, so the robot connects by itself every visit.
 * No-op when nothing is remembered (Web Serial can't prompt without a click) or
 * already connected — the Connect button still covers the first-time grant.
 */
export async function autoConnect(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.serial || !serialAutoAllowed()) return false;
  // NEVER disturb an existing connection. This runs on mount of BOTH the Control and
  // Block Coding pages, so if the user connected over BLE on one page, opening the
  // other must not fire a serial connect — connect('serial') calls disconnect() first,
  // which tears down the live BLE link and then times out its own handshake (no
  // HELLO_ACK) on a board that's on battery/BLE only. connect() sets the store
  // transport before its handshake, so a truthy transport also catches an in-flight
  // BLE connect. Also guards StrictMode's double-invoke.
  const st = getState();
  if (autoConnecting || st.transport || st.connState === 'connected' || st.connState === 'connecting') {
    return false;
  }
  autoConnecting = true;
  try {
    const ports = await navigator.serial.getPorts();
    if (ports.length === 0) return false;
    await connect('serial');
    return true;
  } catch {
    return false; // stay quiet; the Connect button still works
  } finally {
    autoConnecting = false;
  }
}

/** Disconnect the active transport (if any) — USER-initiated, so no auto-reconnect. */
export async function disconnect(): Promise<void> {
  userDisconnected = true;
  setSerialAuto(false);
  saveLink(null); // an explicit disconnect also stops auto-resume on the next visit
  clearReconnect();
  await teardown();
}

/** Emergency stop through the active transport, if connected. */
export async function estop(): Promise<void> {
  const { transport } = getState();
  if (transport) {
    await transport.estop().catch((err) => console.warn('estop failed', err));
  }
}
