// src/transport/SerialTransport.ts
//
// Web Serial (USB) transport — identical wire protocol to BLE. Fallback path for
// Chromium browsers without Web Bluetooth, and for wired benches.

import { BaseTransport } from './BaseTransport';

const BAUD_RATE = 115200;

// Pre-filter Chrome's port picker to the USB-serial chips used on our ESP32 board so
// the user sees ~one obvious device instead of a confusing list. CH340 (our CH340C),
// plus CP210x / FTDI / PL2303 so board revisions still show up. Filters only limit
// which devices appear; picking is still a required first-time user gesture.
const SERIAL_FILTERS: SerialPortFilter[] = [
  { usbVendorId: 0x1a86 }, // WCH CH340 / CH341 / CH9102 (Robotku's chip)
  { usbVendorId: 0x10c4 }, // Silicon Labs CP210x
  { usbVendorId: 0x0403 }, // FTDI
  { usbVendorId: 0x067b }, // Prolific PL2303
];

export class SerialTransport extends BaseTransport {
  readonly kind = 'serial' as const;

  private port: SerialPort | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private decoder = new TextDecoder();
  private readLoopActive = false;

  protected async openTransport(): Promise<void> {
    if (!navigator.serial) {
      throw new Error('Web Serial is not available in this browser.');
    }

    // Reuse a port the user already granted so Chrome's native picker (the plain
    // "USB ttyUSB…" popup) only appears the FIRST time. getPorts() needs no user
    // gesture. If the remembered port is gone (unplugged/replaced), fall back to
    // the picker.
    const remembered = (await navigator.serial.getPorts())[0] ?? null;
    let port = remembered;
    // The port picker may only open for a real click. autoConnect / reconnect run
    // without one; asking anyway popped Chrome's picker over and over.
    const pick = () => {
      if (navigator.userActivation && !navigator.userActivation.isActive) {
        throw new Error('Port serial belum dipilih — klik "Kabel USB" untuk memilih port.');
      }
      return navigator.serial.requestPort({ filters: SERIAL_FILTERS });
    };
    try {
      if (!port) port = await pick();
      // A remembered port may still be OPEN from a prior/failed attempt (its
      // close() can fail). Reuse it instead of re-opening — closeTransport already
      // releases the stream locks, so its readable/writable are usable. Only open()
      // when it's actually closed, avoiding "The port is already open".
      if (!port.readable && !port.writable) {
        await port.open({ baudRate: BAUD_RATE });
      }
    } catch (err) {
      if (!remembered) throw err; // picker cancelled or genuinely failed
      port = await pick(); // remembered port dead → pick
      if (!port.readable && !port.writable) await port.open({ baudRate: BAUD_RATE });
    }
    this.port = port;

    if (!this.port.writable || !this.port.readable) {
      throw new Error('Serial port has no readable/writable stream.');
    }
    this.writer = this.port.writable.getWriter();
    this.reader = this.port.readable.getReader();

    this.readLoopActive = true;
    void this.readLoop();
  }

  protected async closeTransport(): Promise<void> {
    this.readLoopActive = false;
    try {
      await this.reader?.cancel();
    } catch {
      /* ignore */
    }
    try {
      this.reader?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.writer?.close();
    } catch {
      /* ignore */
    }
    try {
      this.writer?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.port?.close();
    } catch {
      /* ignore */
    }
    this.reader = null;
    this.writer = null;
    this.port = null;
  }

  protected async writeChunk(bytes: Uint8Array): Promise<void> {
    if (!this.writer) throw new Error('Serial not connected');
    await this.writer.write(bytes);
  }

  private async readLoop(): Promise<void> {
    if (!this.reader) return;
    try {
      while (this.readLoopActive) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) this.handleIncoming(this.decoder.decode(value));
      }
    } catch (err) {
      console.warn('[serial] read loop ended', err);
    } finally {
      if (this.readLoopActive) {
        // Loop ended unexpectedly (cable pulled) -> failsafe.
        this.handleUnexpectedDisconnect();
      }
    }
  }
}
