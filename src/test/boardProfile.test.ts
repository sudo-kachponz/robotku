// P0 self-check: BoardProfile is the single source of truth and HELLO_ACK overrides it.
import { describe, it, expect } from 'vitest';
import {
  robotkuEsp32V3,
  DEFAULT_BOARD_PROFILE,
  isSupported,
  portIsWired,
  profileFromHello,
} from '../domain/boardProfile';
import { SimSink } from '../runtime/SimSink';

describe('BoardProfile (P0)', () => {
  it('supports real hardware opcodes, rejects ghost ones', () => {
    // default = Makerkit S3 v1.3 (the board we ship)
    expect(isSupported('MOVE_TIMED')).toBe(true);
    expect(isSupported('SET_PORT')).toBe(true);
    expect(isSupported('PLAY_TONE')).toBe(true);
    expect(isSupported('SET_LED_COLOR')).toBe(true);
    expect(isSupported('LCD_SHAPE')).toBe(true);          // drawn on the OLED
    expect(isSupported('GET_SENSOR_DATA')).toBe(true);    // touch, mic, AUX, HC-SR04
    // no matrix / head servo / gripper / encoders on this board
    expect(isSupported('DISPLAY_MATRIX')).toBe(false);
    expect(isSupported('SET_HEAD_POSITION')).toBe(false);
    expect(isSupported('SET_GRIPPER')).toBe(false);
    expect(isSupported('RESET_HEADING')).toBe(false);
    // the legacy V3 profile still gates its own (smaller) set
    expect(isSupported('LCD_SHAPE', robotkuEsp32V3)).toBe(false);
    expect(isSupported('GET_SENSOR_DATA', robotkuEsp32V3)).toBe(false);
  });

  it('never guards host-only opcodes', () => {
    expect(isSupported('WAIT')).toBe(true);
    expect(isSupported('META_START_LOOP')).toBe(true);
    expect(isSupported('AI_CAMERA')).toBe(true);
  });

  it('reports wired ports from the static table', () => {
    expect(portIsWired(1)).toBe(true);
    expect(portIsWired(3)).toBe(false); // aux PWM, not soldered
    expect(portIsWired(8)).toBe(false); // doesn't exist
  });

  it('lets HELLO_ACK override caps and ports', () => {
    const oneServo = profileFromHello(['SET_PORT', 'STOP_ALL'], [1]);
    expect(isSupported('MOVE_TIMED', oneServo)).toBe(false);
    expect(isSupported('SET_PORT', oneServo)).toBe(true);
    expect(portIsWired(1, oneServo)).toBe(true);
    expect(portIsWired(2, oneServo)).toBe(false); // right servo not wired on bench board
  });

  it('falls back to static profile when HELLO_ACK omits fields', () => {
    const same = profileFromHello(undefined, undefined);
    expect(same.opcodes).toBe(DEFAULT_BOARD_PROFILE.opcodes);
    expect(same.ports).toBe(DEFAULT_BOARD_PROFILE.ports);
  });

  it('SimSink.setProfile adopts a connected board live (mirror mode)', async () => {
    const sink = new SimSink(); // static S3: turning works
    await sink.exec({ command: 'TURN_TIMED', params: { direction: 'left', speed: 60, duration_ms: 100 } });
    expect(sink.getState().simConsole).toHaveLength(0);

    // A one-servo bench board connects → turning is no longer runnable.
    sink.setProfile(profileFromHello(['SET_PORT', 'STOP_ALL', 'MOVE_TIMED'], [1]));
    await sink.exec({ command: 'TURN_TIMED', params: { direction: 'left', speed: 60, duration_ms: 100 } });
    expect(sink.getState().simConsole.some((m) => m.includes('TURN_TIMED'))).toBe(true);
  });
});
