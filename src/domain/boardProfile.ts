// src/domain/boardProfile.ts
//
// P0 — the ONE source of truth for what a board can actually do, derived from the
// ESP32_Controller_V3 schematic (see pin.md "FAKTA HARDWARE"). robotProfiles.ts
// stays the flat opcode DICTIONARY (every command the language can emit); THIS
// file decides "supported or not" per board. Read by the toolbox guard (P1), the
// simulator (P2) and the reconciliation test (P3) so they can never disagree.
//
// A static profile (robotkuEsp32V3) is the fallback used offline / for guests /
// in the simulator. When a real robot connects, HELLO_ACK's capabilities[]/ports[]
// OVERRIDE it via profileFromHello() — the board itself is always the last word.

import { RUNTIME_OPCODES } from './protocol';

const OP = RUNTIME_OPCODES;

/** One physical PWM output port: which GPIO, its role, and whether it's really soldered. */
export interface PortSpec {
  gpio: number;
  role: string;
  wired: boolean;
}

export interface BoardProfile {
  id: string;
  name: string;
  /** DEVICE opcodes this board can execute. Host/meta opcodes are always allowed
   *  (see HOST_ONLY) and are NOT listed here. */
  opcodes: ReadonlySet<string>;
  /** 1-based physical PWM ports. Ports absent from the map don't exist on the board. */
  ports: Record<number, PortSpec>;
  actuators: {
    servoL: boolean;
    servoR: boolean;
    buzzer: boolean;
    rgbLed: boolean;
    /** Addressable WS2812B strip (Makerkit V1.2). Distinct from the V3 discrete rgbLed. */
    neopixel: boolean;
    /** I2S speaker MAX98357A (Makerkit V1.2) — PCM playback + synthesized tones. */
    speaker: boolean;
    oled: boolean;
    gripper: boolean;
  };
  sensors: {
    ultrasonic: boolean;
    temperature: boolean;
    humidity: boolean;
    light: boolean;
    heading: boolean;
    /** I2S microphone INMP441 (Makerkit V1.2) — level / clap / record. */
    mic: boolean;
  };
}

/**
 * Opcodes the HOST runs — never streamed to the board, so they're supported on
 * every profile and must never be guarded/disabled in the toolbox. META_* control
 * flow, host timing, and AI camera opcodes.
 */
export const HOST_ONLY: ReadonlySet<string> = new Set<string>([
  OP.WAIT,
  OP.WAIT_UNTIL,
  OP.GET_AI_DATA,
  OP.AI_CAMERA,
  OP.AI_SET_MODEL,
  OP.AI_SPEAK,
  OP.AI_ASK,
  OP.AI_CONVERSE,
  OP.META_SET_VAR,
  OP.META_FUNC_DEF,
  OP.META_FUNC_END,
  OP.META_CALL,
  OP.META_RETURN,
  OP.META_START_LOOP,
  OP.META_START_INFINITE_LOOP,
  OP.META_END_LOOP,
  OP.META_BREAK_LOOP,
  OP.META_CONTINUE_LOOP,
  OP.META_IF,
  OP.META_ELSE_IF,
  OP.META_ELSE,
  OP.META_END_IF,
]);

// Device opcodes the Robotku V3 hardware can actually drive. Drawn 1:1 from the
// schematic capability line: tank drive (2 servos) + SET_PORT + buzzer tone +
// RGB LED + OLED text. Everything NOT here is UNSUPPORTED on this board.
//
// FW-06 landed: SET_LED_COLOR (RGB on GPIO16/17/5, digital on/off) and DISPLAY_TEXT
// (OLED) now have handlers in main.cpp and are advertised in HELLO_ACK, so the live
// profile enables their blocks. SET_LED_BRIGHTNESS stays listed but is a no-op on the
// digital LED. Gripper stays OFF until a servo/port is configured for it.
const ROBOTKU_V3_OPCODES: ReadonlySet<string> = new Set<string>([
  // Drive — tank, two continuous servos
  OP.driveDirect,
  OP.moveTimed,
  OP.turnTimed,
  OP.steerTimed,
  OP.stop,
  OP.stopAll,
  OP.estop,
  'SET_PORT',
  // Audio — passive buzzer, tone only
  OP.playTone,
  // Display — RGB LED + OLED text
  OP.setLedColor,
  OP.setLedBrightness,
  OP.displayText,
]);

// Device opcodes the Makerkit V1.2 PCB can drive: everything V3 does (same drive
// servos, buzzer, OLED, and SET_LED_COLOR — now steering the WS2812B) PLUS the two
// new I2S peripherals and the addressable strip. GET_SENSOR_DATA is enabled so the
// mic reporters (level/clap, resolved host-side) can run. See docs/pin.md.
const ROBOTKU_MAKERKIT_V12_OPCODES: ReadonlySet<string> = new Set<string>([
  ...ROBOTKU_V3_OPCODES,
  // I2S speaker
  OP.speakerPlayPcm,
  OP.speakerTone,
  // I2S mic
  OP.micRecord,
  OP.micPlayback,
  OP.getSensorData,
  // WS2812B NeoPixel
  OP.neopixelSet,
  OP.neopixelEffect,
]);

/**
 * Default static profile — matches the FAKTA HARDWARE table 1:1 for a fully-built
 * Robotku V3 (both drive servos populated). A one-servo bench board reports the
 * truth over HELLO_ACK and profileFromHello() narrows this down.
 */
export const robotkuEsp32V3: BoardProfile = {
  id: 'robotku-esp32-v3',
  name: 'Robotku V3 (ESP32)',
  opcodes: ROBOTKU_V3_OPCODES,
  ports: {
    1: { gpio: 33, role: 'drive-left', wired: true },
    2: { gpio: 25, role: 'drive-right', wired: true },
    // K2 fix (see docs/pin.md): GPIO26 belongs to PORT 5 (the accessory positional
    // servo, PIN_SERVO_AUX=26 / SERVO_AUX_PORT=5 in config.h), NOT port 3. Port 3's
    // GPIO is not assigned on the V3 schematic — marked -1 (unknown) rather than guessed.
    3: { gpio: -1, role: 'aux-pwm', wired: false },
    4: { gpio: -1, role: 'aux-pwm', wired: false },
    5: { gpio: 26, role: 'aux-servo', wired: false },
  },
  actuators: { servoL: true, servoR: true, buzzer: true, rgbLed: true, neopixel: false, speaker: false, oled: true, gripper: false },
  sensors: { ultrasonic: false, temperature: false, humidity: false, light: false, heading: false, mic: false },
};

/**
 * Makerkit V1.2 — successor PCB of V3. SAME peripherals (2 drive servos, aux servo,
 * OLED, buzzer) but the discrete RGB is replaced by a WS2812B strip and it gains an
 * I2S mic + speaker. Physical GPIOs are unconfirmed pending the schematic (see
 * docs/pin.md / pins_makerkit.h) — the static port GPIOs are -1 here and the live
 * HELLO_ACK ports[] fill in what's really wired. Selected by board name (below).
 */
export const robotkuMakerkitV12: BoardProfile = {
  id: 'robotku-makerkit-v1.2',
  name: 'Robotku Makerkit V1.2',
  opcodes: ROBOTKU_MAKERKIT_V12_OPCODES,
  ports: {
    1: { gpio: -1, role: 'drive-left', wired: true },
    2: { gpio: -1, role: 'drive-right', wired: true },
    3: { gpio: -1, role: 'aux-pwm', wired: false },
    4: { gpio: -1, role: 'aux-pwm', wired: false },
    5: { gpio: -1, role: 'aux-servo', wired: true },
  },
  actuators: { servoL: true, servoR: true, buzzer: true, rgbLed: false, neopixel: true, speaker: true, oled: true, gripper: false },
  sensors: { ultrasonic: false, temperature: false, humidity: false, light: false, heading: false, mic: true },
};

/**
 * Makerkit ESP32-S3 v1.3 — the board we ship. Drive servos P1/P2, accessory servo P5,
 * OLED (the LCD blocks draw on it), buzzer, 4x WS2812B, I2S speaker + mic, TOUCH 1,
 * AUX G1-G6, optional HC-SR04. Opcodes = the 2.6.3/2.7.0 firmware's HELLO_ACK
 * capabilities minus the no-hardware aliases (head/gripper/claw/reset distance/heading).
 * This is the offline / guest / simulator default.
 */
export const robotkuMakerkitS3: BoardProfile = {
  id: 'robotku-makerkit-s3-v1.3',
  name: 'Robotku Makerkit S3 v1.3',
  opcodes: new Set<string>([
    ...ROBOTKU_MAKERKIT_V12_OPCODES,
    'SET_PORT', 'ATTACH', 'DETACH', 'STOP_ALL', 'STOP', 'MOVE_TIMED', 'TURN_TIMED', 'STEER_TIMED',
    'DRIVE_DIRECT', 'ESTOP', 'PLAY_TONE', 'SET_LED_COLOR', 'NEOPIXEL_SET', 'NEOPIXEL_EFFECT',
    'SPEAKER_TONE', 'SPEAKER_PLAY_PCM', 'TTS_BEGIN', 'TTS_CHUNK', 'TTS_END', 'GET_SENSOR_DATA',
    'MIC_STT', 'MIC_STOP', 'DISPLAY_TEXT', 'DISPLAY_BITMAP', 'LCD_TEXT', 'LCD_SHAPE', 'LCD_CLEAR',
    'SET_LED_BRIGHTNESS', 'SET_VOLUME', 'STOP_SOUNDS', 'PLAY_SOUND_EFFECT', 'SET_BPM',
    'RECORD_AUDIO', 'PLAY_RECORDING', 'SET_ANALOG', 'SET_DIGITAL',
  ]),
  ports: {
    1: { gpio: 10, role: 'drive-left', wired: true },
    2: { gpio: 9, role: 'drive-right', wired: true },
    5: { gpio: 19, role: 'aux-servo', wired: true },
  },
  actuators: { servoL: true, servoR: true, buzzer: true, rgbLed: false, neopixel: true, speaker: true, oled: true, gripper: false },
  sensors: { ultrasonic: true, temperature: false, humidity: false, light: false, heading: false, mic: true },
};

/** The profile used whenever no robot is connected (toolbox, docs, simulator). */
export const DEFAULT_BOARD_PROFILE = robotkuMakerkitS3;

/** All known static board profiles, keyed by id. Fallbacks for offline/guest/sim. */
export const BOARD_PROFILES: readonly BoardProfile[] = [robotkuMakerkitS3, robotkuEsp32V3, robotkuMakerkitV12];

/**
 * Pick the STATIC base profile from a HELLO_ACK identity (§7: differentiate by the
 * `board` field). The connected board still wins overall — profileFromHello() then
 * overlays its advertised caps/ports on top of this base. Unknown/old boards fall
 * back to V3, which is the backward-compat guarantee for firmware already in the field.
 */
export function baseProfileForBoard(board?: string): BoardProfile {
  if (board && /s3/i.test(board)) return robotkuMakerkitS3;
  if (board && /makerkit/i.test(board)) return robotkuMakerkitV12;
  return robotkuEsp32V3;
}

/** Is `opcode` runnable on this board? Host/meta opcodes are always true. */
export function isSupported(opcode: string, profile: BoardProfile = robotkuMakerkitS3): boolean {
  if (HOST_ONLY.has(opcode)) return true;
  return profile.opcodes.has(opcode);
}

/** Is physical port `port` (1-based) soldered & usable on this board? */
export function portIsWired(port: number, profile: BoardProfile = robotkuMakerkitS3): boolean {
  return profile.ports[port]?.wired ?? false;
}

/**
 * Fold a live HELLO_ACK into a board profile: the connected robot's advertised
 * capabilities[] and ports[] REPLACE the static guesses (P0 criterion — the board
 * overrides the fallback). Anything the firmware omits keeps the static default.
 */
export function profileFromHello(
  caps: readonly string[] | undefined,
  ports: readonly number[] | undefined,
  base: BoardProfile = robotkuMakerkitS3,
): BoardProfile {
  const opcodes = caps && caps.length ? new Set<string>(caps) : base.opcodes;

  let portMap = base.ports;
  if (ports && ports.length) {
    const wired = new Set(ports);
    portMap = {};
    for (const [num, spec] of Object.entries(base.ports)) {
      portMap[Number(num)] = { ...spec, wired: wired.has(Number(num)) };
    }
    // Ports the board advertises that the static table doesn't know about.
    for (const p of ports) {
      if (!portMap[p]) portMap[p] = { gpio: -1, role: 'unknown', wired: true };
    }
  }

  return { ...base, opcodes, ports: portMap };
}
