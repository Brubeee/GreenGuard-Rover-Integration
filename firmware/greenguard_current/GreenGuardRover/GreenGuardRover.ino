// GreenGuard main controller for classic ESP32 NodeMCU (ESP32-WROOM-32).
// Hardware profile: SmartElex 10D; 4x JGB37-520 motors; Waveshare ESP32-S3-CAM-OV5640;
// two HC-SR04s; SmartElex NEO-M9N GPS; phone connects over BLE.
// MPU6050 serial diagnostics are experimental; no plant counting is included.

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <Wire.h>
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLEUtils.h>
#include <BLE2902.h>
#include <freertos/FreeRTOS.h>
#include "guidance_wire.h"

namespace pins {
constexpr uint8_t motorLeftPwm = 25;
constexpr uint8_t motorLeftDir = 26;
constexpr uint8_t motorRightPwm = 27;
constexpr uint8_t motorRightDir = 14;
constexpr uint8_t sonarLeftTrig = 32;
constexpr uint8_t sonarLeftEcho = 33;
constexpr uint8_t sonarRightTrig = 18;
constexpr uint8_t sonarRightEcho = 19;
constexpr uint8_t imuSda = 21; // proposed; verify before wiring
constexpr uint8_t imuScl = 22; // proposed; verify before wiring
constexpr uint8_t gpsRx = 16;    // from GPS TX
constexpr uint8_t gpsTx = 17;    // to GPS RX
}

static constexpr uint32_t kMotorPwmHz = 400;  // 10D manual permits up to 490 Hz.
static constexpr uint8_t kMotorPwmBits = 8;
static constexpr uint16_t kCruisePermille = 270;
static constexpr uint16_t kGapCrawlPermille = 230;
static constexpr uint16_t kMinimumPathConfidence = 320;
static constexpr uint16_t kPlantVisiblePermille = 70;
static constexpr uint32_t kGuidanceFreshMs = 350;
static constexpr uint32_t kSonarFreshMs = 500;
static constexpr uint32_t kGpsFreshMs = 5000;
static constexpr uint32_t kSonarTriggerPeriodMs = 75;
static constexpr uint32_t kSonarTimeoutUs = 25000;
static constexpr uint32_t kTurnaroundPauseMs = 300;
static constexpr float kRequiredBlankGapMeters = 1.5f;
static constexpr float kNominalFullSpeedMps = 0.336f; // 107 RPM, 60 mm wheel, no-load estimate.
static constexpr uint32_t kStatusPeriodMs = 500;
static constexpr uint8_t kCommandStart = 1;
static constexpr uint8_t kCommandStop = 2;
static constexpr uint8_t kStatusReadyToStart = 1 << 3;

static const char* kServiceUuid = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
static const char* kCommandUuid = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
static const char* kStatusUuid = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";

enum class RoverState : uint8_t {
  STOPPED = 0,
  PASS_OUT = 1,
  GAP_OUT = 2,
  PASS_RETURN = 3,
  GAP_RETURN = 4,
  ROW_COMPLETE = 5,
  FAULT = 6,
};

struct RangeSample {
  float cm = -1.0f;
  uint32_t atMs = 0;
  bool sampled = false;
  bool echo = false;
};

// Commissioning gate: never enable motion until the missing sensors and driver
// have been reviewed and the entire stop chain has been physically validated.
static constexpr bool AUTONOMY_RELEASE_ENABLED = false;
static constexpr bool SONAR_WIRING_CONFIRMED = false;
static constexpr uint8_t kRadioChannel = 6;
// Replace with the Waveshare MAC printed by its serial monitor before operation.
static const uint8_t kCameraMac[6] = {0,0,0,0,0,0};
static portMUX_TYPE radioMux = portMUX_INITIALIZER_UNLOCKED;
static char radioMessage[80];
static size_t radioLength = 0;
static uint32_t radioReceivedAtMs = 0;
static bool radioPending = false;
static bool radioReady = false;
static bool imuReady = false;
static uint32_t imuLastMs = 0;
static HardwareSerial gpsLink(2);
static BLECharacteristic* statusCharacteristic = nullptr;
static BLEServer* bleServer = nullptr;
static volatile bool phoneConnected = false;
static portMUX_TYPE commandMux = portMUX_INITIALIZER_UNLOCKED;
static uint8_t pendingCommand = 0;
static RangeSample rangeLeft;
static RangeSample rangeRight;
static RoverState state = RoverState::STOPPED;
static ggwire::Guidance guidance;
static bool guidanceSeen = false;
static bool sequenceSeen = false;
static bool gpsFix = false;
static double gpsLatitude = 0.0;
static double gpsLongitude = 0.0;
static uint32_t gpsFixAtMs = 0;
static uint32_t guidanceAtMs = 0;
static uint32_t lastStatusAtMs = 0;
static uint32_t lastSonarAtMs = 0;
static uint32_t gapLastIntegrateMs = 0;
static uint32_t turnaroundPauseUntilMs = 0;
static float gapEstimateMeters = 0.0f;
static uint8_t completedPasses = 0;
static uint8_t sonarTurn = 0;
static bool haltedByCommand = false;
static bool turnaroundPausePending = false;
static char gpsLine[128];
static size_t gpsLineLength = 0;
static const uint8_t kSonarByteNoEcho = 255;

static void allMotorsStop() {
  ledcWrite(pins::motorLeftPwm, 0);
  ledcWrite(pins::motorRightPwm, 0);
}

static void setMotor(uint8_t pwmPin, uint8_t dirPin, bool forward, uint16_t speedPermille) {
  if (speedPermille == 0) {
    ledcWrite(pwmPin, 0);
    return;
  }
  digitalWrite(dirPin, forward ? HIGH : LOW);
  // In independent PWM mode, 8-94% input maps to 8-100% motor speed.
  // Convert the requested motor-speed percentage back to the driver's input range.
  float motorSpeedPercent = static_cast<float>(speedPermille) / 10.0f;
  if (motorSpeedPercent < 8.0f) motorSpeedPercent = 8.0f;
  if (motorSpeedPercent > 100.0f) motorSpeedPercent = 100.0f;
  float inputPercent = 8.0f + ((motorSpeedPercent - 8.0f) * 86.0f / 92.0f);
  if (inputPercent > 94.0f) inputPercent = 94.0f;
  const uint8_t duty = static_cast<uint8_t>((inputPercent * 255.0f / 100.0f) + 0.5f);
  ledcWrite(pwmPin, duty);
}

static void drive(uint16_t leftSpeed, uint16_t rightSpeed, bool forward) {
  if (!AUTONOMY_RELEASE_ENABLED) { allMotorsStop(); return; }
  setMotor(pins::motorLeftPwm, pins::motorLeftDir, forward, leftSpeed);
  setMotor(pins::motorRightPwm, pins::motorRightDir, forward, rightSpeed);
}

static void latchFault() {
  allMotorsStop();
  turnaroundPausePending = false;
  state = RoverState::FAULT;
}

static void setStopped() {
  allMotorsStop();
  // A normal Stop or BLE disconnect must never clear a latched safety fault.
  if (state != RoverState::FAULT) {
    state = RoverState::STOPPED;
    gapEstimateMeters = 0.0f;
  }
  turnaroundPausePending = false;
  haltedByCommand = true;
}

static bool parseNmeaCoord(const char* value, const char* hemisphere, double& degrees) {
  if (!value || !hemisphere || !*value || !*hemisphere) return false;
  const double raw = atof(value);
  const int whole = static_cast<int>(raw / 100.0);
  double converted = whole + (raw - whole * 100.0) / 60.0;
  if (hemisphere[0] == 'S' || hemisphere[0] == 'W') converted = -converted;
  degrees = converted;
  return true;
}

static bool nmeaChecksumOk(const char* line) {
  if (!line || line[0] != '$') return false;
  const char* star = strchr(line, '*');
  if (!star || strlen(star + 1) < 2) return false;
  uint8_t checksum = 0;
  for (const char* p = line + 1; p < star; ++p) checksum ^= static_cast<uint8_t>(*p);
  char* end = nullptr;
  const unsigned long expected = strtoul(star + 1, &end, 16);
  return end != star + 1 && checksum == static_cast<uint8_t>(expected);
}

static void handleNmeaLine(char* line) {
  if (!nmeaChecksumOk(line)) return;
  char* star = strchr(line, '*');
  if (star) *star = '\0';
  char* fields[16] = {};
  size_t count = 0;
  // NMEA empty fields are meaningful; strtok_r collapses consecutive commas
  // and shifts positions, allowing an invalid fix to be misinterpreted.
  fields[count++] = line;
  for (char* p = line; *p && count < 16; ++p) {
    if (*p == ',') { *p = '\0'; fields[count++] = p + 1; }
  }
  if (!count || !fields[0]) return;
  if (strlen(fields[0]) < 3) return;
  const char* type = fields[0] + strlen(fields[0]) - 3;
  double lat = 0.0, lon = 0.0;
  if (strcmp(type, "RMC") == 0 && count > 6) {
    gpsFix = strcmp(fields[2], "A") == 0 && parseNmeaCoord(fields[3], fields[4], lat) &&
             parseNmeaCoord(fields[5], fields[6], lon);
  } else if (strcmp(type, "GGA") == 0 && count > 6) {
    gpsFix = atoi(fields[6]) > 0 && parseNmeaCoord(fields[2], fields[3], lat) &&
             parseNmeaCoord(fields[4], fields[5], lon);
  } else {
    return;
  }
  if (gpsFix) {
    gpsLatitude = lat;
    gpsLongitude = lon;
    gpsFixAtMs = millis();
  }
}

static void pollGps() {
  while (gpsLink.available()) {
    const char c = static_cast<char>(gpsLink.read());
    if (c == '\n') {
      gpsLine[gpsLineLength] = '\0';
      handleNmeaLine(gpsLine);
      gpsLineLength = 0;
    } else if (c != '\r' && gpsLineLength < sizeof(gpsLine) - 1) {
      gpsLine[gpsLineLength++] = c;
    } else if (gpsLineLength >= sizeof(gpsLine) - 1) {
      gpsLineLength = 0;
    }
  }
}

// ESP-NOW callback runs on the Wi-Fi task; copy only, parse in the main loop.
static void onGuidance(const esp_now_recv_info_t* info, const uint8_t* data, int len) {
  const uint8_t zero[6] = {};
  if (!info || !info->src_addr || memcmp(kCameraMac, zero, 6) == 0 ||
      memcmp(info->src_addr, kCameraMac, 6) != 0 || len <= 0 || len >= 80) return;
  portENTER_CRITICAL(&radioMux);
  memcpy(radioMessage, data, len);
  radioMessage[len] = 0;
  radioLength = len;
  radioReceivedAtMs = millis();
  radioPending = true;
  portEXIT_CRITICAL(&radioMux);
}

static void pollCamera() {
  char line[80];
  uint32_t receivedAt = 0;
  bool available = false;
  portENTER_CRITICAL(&radioMux);
  if (radioPending) {
    memcpy(line, radioMessage, radioLength + 1);
    receivedAt = radioReceivedAtMs;
    radioPending = false;
    available = true;
  }
  portEXIT_CRITICAL(&radioMux);
  if (!available || static_cast<uint32_t>(millis() - receivedAt) > kGuidanceFreshMs) return;
  ggwire::Guidance candidate;
  if (ggwire::parse(line, candidate) &&
      (!sequenceSeen || ggwire::newerSequence(candidate.sequence, guidance.sequence))) {
    guidance = candidate;
    sequenceSeen = true;
    guidanceSeen = true;
    guidanceAtMs = receivedAt;
  }
  // Camera reboot recovery requires rebooting both controllers. Do not silently
  // accept an old/replayed sequence when the link goes stale.
}

static void initImu() {
  Wire.begin(pins::imuSda, pins::imuScl, 100000);
  Wire.setTimeOut(20);
  Wire.beginTransmission(0x68);
  Wire.write(0x6b); // MPU6050 PWR_MGMT_1
  Wire.write(0);
  imuReady = Wire.endTransmission() == 0;
  Serial.printf("MPU6050 at 0x68: %s\n", imuReady ? "responding" : "not detected");
}

static void pollImu() {
  if (!imuReady || static_cast<uint32_t>(millis() - imuLastMs) < 1000) return;
  imuLastMs = millis();
  Wire.beginTransmission(0x68);
  Wire.write(0x3b);
  if (Wire.endTransmission(false) != 0 || Wire.requestFrom(0x68, 14) != 14) {
    imuReady = false;
    Serial.println("MPU6050 read failed");
    return;
  }
  int16_t v[7];
  for (int i=0;i<7;i++) v[i] = static_cast<int16_t>((Wire.read()<<8) | Wire.read());
  Serial.printf("IMU accel raw %d %d %d; gyro raw %d %d %d\n", v[0],v[1],v[2],v[4],v[5],v[6]);
}

static RangeSample measureSonar(uint8_t trigPin, uint8_t echoPin) {
  RangeSample sample;
  sample.sampled = true;
  sample.atMs = millis();
  digitalWrite(trigPin, LOW);
  delayMicroseconds(3);
  digitalWrite(trigPin, HIGH);
  delayMicroseconds(10);
  digitalWrite(trigPin, LOW);
  const uint32_t duration = pulseIn(echoPin, HIGH, kSonarTimeoutUs);
  if (duration > 0) {
    sample.cm = static_cast<float>(duration) * 0.0343f / 2.0f;
    sample.echo = true;
  }
  return sample;
}

static void pollSonars() {
  if (!SONAR_WIRING_CONFIRMED) return;
  const uint32_t now = millis();
  if (static_cast<uint32_t>(now - lastSonarAtMs) < kSonarTriggerPeriodMs) return;
  lastSonarAtMs = now;
  if (sonarTurn == 0) rangeLeft = measureSonar(pins::sonarLeftTrig, pins::sonarLeftEcho);
  else rangeRight = measureSonar(pins::sonarRightTrig, pins::sonarRightEcho);
  sonarTurn = static_cast<uint8_t>(1 - sonarTurn);
}

static bool fresh(const RangeSample& sample, uint32_t now) {
  return sample.sampled && static_cast<uint32_t>(now - sample.atMs) <= kSonarFreshMs;
}

static uint8_t sonarByte(const RangeSample& sample, uint32_t now) {
  if (!fresh(sample, now) || !sample.echo) return kSonarByteNoEcho;
  if (sample.cm > 254.0f) return 254;
  if (sample.cm < 0.0f) return kSonarByteNoEcho;
  return static_cast<uint8_t>(sample.cm + 0.5f);
}

static uint8_t stateCode() { return static_cast<uint8_t>(state); }

static void sendStatus() {
  if (!statusCharacteristic || !phoneConnected) return;
  const uint32_t now = millis();
  const bool gpsFresh = gpsFix && static_cast<uint32_t>(now - gpsFixAtMs) <= kGpsFreshMs;
  uint8_t packet[16] = {};
  const bool inputsFresh = AUTONOMY_RELEASE_ENABLED && SONAR_WIRING_CONFIRMED && fresh(rangeLeft, now) && fresh(rangeRight, now) && guidanceSeen &&
                           static_cast<uint32_t>(now - guidanceAtMs) <= kGuidanceFreshMs &&
                           guidance.confidence >= kMinimumPathConfidence;
  packet[0] = stateCode();
  packet[1] = static_cast<uint8_t>((gpsFresh ? 1 : 0) | (fresh(rangeLeft, now) && rangeLeft.echo ? 2 : 0) |
                                   (fresh(rangeRight, now) && rangeRight.echo ? 4 : 0) |
                                   (inputsFresh ? kStatusReadyToStart : 0));
  packet[2] = sonarByte(rangeLeft, now);
  packet[3] = sonarByte(rangeRight, now);
  packet[4] = static_cast<uint8_t>(guidance.confidence / 4);
  const int32_t lat = gpsFresh ? static_cast<int32_t>(gpsLatitude * 100000.0) : 0;
  const int32_t lon = gpsFresh ? static_cast<int32_t>(gpsLongitude * 100000.0) : 0;
  memcpy(packet + 5, &lat, sizeof(lat));
  memcpy(packet + 9, &lon, sizeof(lon));
  packet[13] = completedPasses;
  packet[14] = guidance.greenPermille > 255 ? 255 : static_cast<uint8_t>(guidance.greenPermille);
  packet[15] = haltedByCommand ? 1 : 0;
  statusCharacteristic->setValue(packet, sizeof(packet));
  statusCharacteristic->notify();
}

class RoverServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer*) override { phoneConnected = true; }
  void onDisconnect(BLEServer*) override {
    phoneConnected = false;
    portENTER_CRITICAL(&commandMux);
    pendingCommand = kCommandStop;
    portEXIT_CRITICAL(&commandMux);
    BLEDevice::startAdvertising();
  }
};

class RoverCommandCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic* characteristic) override {
    const std::string value = characteristic->getValue();
    if (value.empty()) return;
    const uint8_t received = static_cast<uint8_t>(value[0]);
    if (received != kCommandStart && received != kCommandStop) return;
    portENTER_CRITICAL(&commandMux);
    // A pending Stop cannot be replaced by a Start before the control loop sees it.
    if (received == kCommandStop || pendingCommand != kCommandStop) pendingCommand = received;
    portEXIT_CRITICAL(&commandMux);
  }
};

static void startRowPass() {
  if (!phoneConnected) return;
  const uint32_t now = millis();
  const bool inputsFresh = AUTONOMY_RELEASE_ENABLED && SONAR_WIRING_CONFIRMED && fresh(rangeLeft, now) && fresh(rangeRight, now) && guidanceSeen &&
                           static_cast<uint32_t>(now - guidanceAtMs) <= kGuidanceFreshMs &&
                           guidance.confidence >= kMinimumPathConfidence;
  if (!inputsFresh || (state != RoverState::STOPPED && state != RoverState::ROW_COMPLETE)) return;
  completedPasses = 0;
  gapEstimateMeters = 0.0f;
  turnaroundPausePending = false;
  haltedByCommand = false;
  state = RoverState::PASS_OUT;
  allMotorsStop();
}

static void handlePhoneCommand() {
  portENTER_CRITICAL(&commandMux);
  const uint8_t command = pendingCommand;
  pendingCommand = 0;
  portEXIT_CRITICAL(&commandMux);
  if (!command) return;
  if (command == kCommandStop) {
    setStopped();
  } else if (command == kCommandStart) {
    startRowPass();
  }
}

static void updateMotion() {
  const uint32_t now = millis();
  if (state == RoverState::STOPPED || state == RoverState::ROW_COMPLETE || state == RoverState::FAULT) {
    allMotorsStop();
    return;
  }
  if (!phoneConnected) {
    setStopped();
    return;
  }
  if (!guidanceSeen || static_cast<uint32_t>(now - guidanceAtMs) > kGuidanceFreshMs) {
    latchFault();
    return;
  }

  const bool sonarFresh = fresh(rangeLeft, now) && fresh(rangeRight, now);
  if (!sonarFresh) {
    latchFault();
    return;
  }

  // Keep servicing BLE, camera, GPS and sonar during the brief stopped pause.
  // A blocking delay here can make otherwise healthy guidance appear stale.
  if (turnaroundPausePending) {
    allMotorsStop();
    if (static_cast<int32_t>(now - turnaroundPauseUntilMs) < 0) return;
    turnaroundPausePending = false;
  }

  const bool noEchoEither = !rangeLeft.echo || !rangeRight.echo;
  const bool plantsVisible = guidance.greenPermille >= kPlantVisiblePermille;
  const bool blankGapCandidate = noEchoEither && !plantsVisible;

  if (state == RoverState::PASS_OUT || state == RoverState::PASS_RETURN) {
    if (blankGapCandidate) {
      state = (state == RoverState::PASS_OUT) ? RoverState::GAP_OUT : RoverState::GAP_RETURN;
      gapEstimateMeters = 0.0f;
      gapLastIntegrateMs = now;
    } else if (guidance.confidence >= kMinimumPathConfidence) {
      int32_t steering = guidance.steering;
      if (state == RoverState::PASS_RETURN) steering = -steering;
      int32_t left = static_cast<int32_t>(kCruisePermille) + steering * 3 / 5;
      int32_t right = static_cast<int32_t>(kCruisePermille) - steering * 3 / 5;
      if (left < 100) left = 100;
      if (right < 100) right = 100;
      if (left > 400) left = 400;
      if (right > 400) right = 400;
      drive(static_cast<uint16_t>(left), static_cast<uint16_t>(right), state == RoverState::PASS_OUT);
    } else {
      latchFault();
    }
    return;
  }

  if (state == RoverState::GAP_OUT || state == RoverState::GAP_RETURN) {
    if (plantsVisible && guidance.confidence >= kMinimumPathConfidence) {
      state = (state == RoverState::GAP_OUT) ? RoverState::PASS_OUT : RoverState::PASS_RETURN;
      gapEstimateMeters = 0.0f;
      drive(kCruisePermille, kCruisePermille, state == RoverState::PASS_OUT);
      return;
    }
    const uint32_t elapsed = static_cast<uint32_t>(now - gapLastIntegrateMs);
    gapLastIntegrateMs = now;
    gapEstimateMeters += (static_cast<float>(kGapCrawlPermille) / 1000.0f) *
                          kNominalFullSpeedMps * static_cast<float>(elapsed) / 1000.0f;
    drive(kGapCrawlPermille, kGapCrawlPermille, state == RoverState::GAP_OUT);
    if (gapEstimateMeters >= kRequiredBlankGapMeters) {
      allMotorsStop();
      if (state == RoverState::GAP_OUT) {
        completedPasses = 1;
        state = RoverState::PASS_RETURN;
        turnaroundPauseUntilMs = now + kTurnaroundPauseMs;
        turnaroundPausePending = true;
      } else {
        completedPasses = 2;
        state = RoverState::ROW_COMPLETE;
      }
      gapEstimateMeters = 0.0f;
    }
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(pins::motorLeftDir, OUTPUT);
  pinMode(pins::motorRightDir, OUTPUT);
  pinMode(pins::sonarLeftTrig, OUTPUT);
  pinMode(pins::sonarRightTrig, OUTPUT);
  pinMode(pins::sonarLeftEcho, INPUT);
  pinMode(pins::sonarRightEcho, INPUT);
  digitalWrite(pins::sonarLeftTrig, LOW);
  digitalWrite(pins::sonarRightTrig, LOW);
  ledcAttach(pins::motorLeftPwm, kMotorPwmHz, kMotorPwmBits);
  ledcAttach(pins::motorRightPwm, kMotorPwmHz, kMotorPwmBits);
  allMotorsStop();
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(kRadioChannel, WIFI_SECOND_CHAN_NONE);
  radioReady = esp_now_init() == ESP_OK;
  if (radioReady) radioReady = esp_now_register_recv_cb(onGuidance) == ESP_OK;
  Serial.printf("Rover MAC: %s; ESP-NOW %s\n", WiFi.macAddress().c_str(), radioReady ? "ready" : "FAILED");
  initImu();
  gpsLink.begin(9600, SERIAL_8N1, pins::gpsRx, pins::gpsTx);

  BLEDevice::init("GreenGuard Rover");
  BLEDevice::setMTU(64);
  bleServer = BLEDevice::createServer();
  bleServer->setCallbacks(new RoverServerCallbacks());
  BLEService* service = bleServer->createService(kServiceUuid);
  BLECharacteristic* command = service->createCharacteristic(
      kCommandUuid, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  command->setCallbacks(new RoverCommandCallbacks());
  statusCharacteristic = service->createCharacteristic(
      kStatusUuid, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY);
  statusCharacteristic->addDescriptor(new BLE2902());
  uint8_t stopped[16] = {};
  statusCharacteristic->setValue(stopped, sizeof(stopped));
  service->start();
  BLEAdvertising* advertising = BLEDevice::getAdvertising();
  advertising->addServiceUUID(kServiceUuid);
  advertising->start();
  Serial.println("GreenGuard main controller ready; motors remain stopped until phone Start.");
}

void loop() {
  pollCamera();
  pollGps();
  pollImu();
  pollSonars();
  handlePhoneCommand();
  updateMotion();
  const uint32_t now = millis();
  if (static_cast<uint32_t>(now - lastStatusAtMs) >= kStatusPeriodMs) {
    lastStatusAtMs = now;
    sendStatus();
  }
}
