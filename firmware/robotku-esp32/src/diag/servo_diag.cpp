/* ============================================================================
 * servo_diag.cpp — bench diagnostic for the Makerkit v1.3 drive servos.
 * Built ONLY by `pio run -e servo_diag` (excluded from every real env).
 * Not the robot firmware: no BLE/WiFi/relay/watchdog. Re-flash makerkit_s3 after.
 *
 * Isolates WHY the servos don't move, one layer at a time (115200, Newline):
 *   g  GPIO toggle 1 Hz on PWM1/PWM2 signal pins  -> measure with multimeter/LED
 *      (0 V / 3.3 V alternating). No change = wrong pin / broken trace.
 *   l  raw LEDC 50 Hz pulses (no ESP32Servo): 1000 us 2 s, 1500 us 1 s, 2000 us 2 s
 *      Moves here but not in 's' = library (MCPWM on S3) problem.
 *   s  ESP32Servo exactly like main.cpp (attach 500..2400, write 180 / 90 / 0)
 *   x  stop everything (pins LOW)
 * Nothing moves in 'l' AND the pin toggles in 'g' -> servo power / wiring.
 * ==========================================================================*/
#include <Arduino.h>
#include <ESP32Servo.h>
#include "../pins_makerkit_s3.h"

static const int PINS[2] = { PIN_SERVO_L, PIN_SERVO_R };
static const char* NAMES[2] = { "PWM1/L", "PWM2/R" };

enum Mode { IDLE, GPIO_TOGGLE, LEDC_RAW, SERVO_LIB };
static Mode mode = IDLE;
static unsigned long phaseAt = 0;
static int phase = 0;
static Servo sv[2];
static bool svAttached = false;

static const int LEDC_BITS = 14;      // S3 LEDC max at 50 Hz
static uint32_t usToDuty(int us) { return (uint32_t)us * ((1UL << LEDC_BITS) - 1) / 20000UL; }

static void releaseAll() {
  if (svAttached) { sv[0].detach(); sv[1].detach(); svAttached = false; }
  for (int i = 0; i < 2; i++) {
    ledcDetachPin(PINS[i]);
    pinMode(PINS[i], OUTPUT);
    digitalWrite(PINS[i], LOW);
  }
}

static void start(Mode m) {
  releaseAll();
  mode = m; phase = 0; phaseAt = 0;
  if (m == LEDC_RAW) {
    for (int i = 0; i < 2; i++) {
      double f = ledcSetup(i, 50, LEDC_BITS);
      ledcAttachPin(PINS[i], i);
      Serial.printf("[ledc] ch%d -> GPIO%d (%s), setup freq=%.1f Hz%s\n",
                    i, PINS[i], NAMES[i], f, f == 0 ? "  <-- FAILED" : "");
    }
  } else if (m == SERVO_LIB) {
    for (int i = 0; i < 2; i++) {
      // Printed BEFORE the call: if the board hangs inside attach(), this is the
      // last line you'll see (main.cpp froze exactly here on `cw 2000`).
      Serial.printf("[servo] attaching GPIO%d (%s)...\n", PINS[i], NAMES[i]);
      Serial.flush();
      sv[i].setPeriodHertz(50);
      int ch = sv[i].attach(PINS[i], 500, 2400);
      Serial.printf("[servo] attach GPIO%d (%s) -> channel %d, attached=%d\n",
                    PINS[i], NAMES[i], ch, (int)sv[i].attached());
    }
    svAttached = true;
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);
  ESP32PWM::allocateTimer(0); ESP32PWM::allocateTimer(1);
  ESP32PWM::allocateTimer(2); ESP32PWM::allocateTimer(3);
  releaseAll();
  Serial.printf("\n=== servo_diag (%s) ===\n", BOARD_NAME);
  Serial.printf("PWM1/L = GPIO%d, PWM2/R = GPIO%d\n", PIN_SERVO_L, PIN_SERVO_R);
  Serial.println("g = GPIO toggle | l = raw LEDC | s = ESP32Servo | x = stop");
}

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == 'g') { start(GPIO_TOGGLE); Serial.println("[mode] GPIO toggle 1 Hz (ukur 0V/3.3V di pin sinyal)"); }
    if (c == 'l') { start(LEDC_RAW);    Serial.println("[mode] LEDC raw 50 Hz"); }
    if (c == 's') { start(SERVO_LIB);   Serial.println("[mode] ESP32Servo"); }
    if (c == 'x') { releaseAll(); mode = IDLE; Serial.println("[mode] stop"); }
  }

  unsigned long now = millis();
  if (mode == GPIO_TOGGLE && now - phaseAt >= 1000) {
    phaseAt = now; phase ^= 1;
    for (int i = 0; i < 2; i++) digitalWrite(PINS[i], phase ? HIGH : LOW);
    Serial.printf("[gpio] %s\n", phase ? "HIGH (3.3V)" : "LOW (0V)");
  }
  if (mode == LEDC_RAW) {
    static const int US[3]  = { 1000, 1500, 2000 };
    static const int DUR[3] = { 2000, 1000, 2000 };
    if (phaseAt == 0 || now - phaseAt >= (unsigned long)DUR[phase]) {
      if (phaseAt != 0) phase = (phase + 1) % 3;
      phaseAt = now;
      for (int i = 0; i < 2; i++) ledcWrite(i, usToDuty(US[phase]));
      Serial.printf("[ledc] %d us (%s)\n", US[phase],
                    phase == 1 ? "stop" : (phase == 0 ? "arah -" : "arah +"));
    }
  }
  if (mode == SERVO_LIB) {
    static const int DEG[3] = { 180, 90, 0 };
    static const int DUR[3] = { 2000, 1000, 2000 };
    if (phaseAt == 0 || now - phaseAt >= (unsigned long)DUR[phase]) {
      if (phaseAt != 0) phase = (phase + 1) % 3;
      phaseAt = now;
      for (int i = 0; i < 2; i++) sv[i].write(DEG[phase]);
      Serial.printf("[servo] write(%d) -> %d us\n", DEG[phase], sv[0].readMicroseconds());
    }
  }
}
