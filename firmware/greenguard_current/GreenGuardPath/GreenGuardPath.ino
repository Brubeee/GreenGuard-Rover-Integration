// GreenGuard path guidance for Waveshare ESP32-S3-CAM-OV5640.
// Uses the OV5640 as a simple green-row-edge sensor; it does not run best.pt.
// best.pt remains on the phone for single-photo crop-specific classification.

#include <Arduino.h>
#include "esp_camera.h"
#include "img_converters.h"
#include "driver/gpio.h"
#include <Wire.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include "guidance_wire.h"
#include "vision_summary.h"

// Pin map from Waveshare's ESP32-S3-CAM-OVxxxx board support package.
static constexpr int CAM_XCLK = 38;
static constexpr int CAM_PCLK = 41;
static constexpr int CAM_VSYNC = 17;
static constexpr int CAM_HREF = 18;
static constexpr int CAM_D0 = 45;
static constexpr int CAM_D1 = 47;
static constexpr int CAM_D2 = 48;
static constexpr int CAM_D3 = 46;
static constexpr int CAM_D4 = 42;
static constexpr int CAM_D5 = 40;
static constexpr int CAM_D6 = 39;
static constexpr int CAM_D7 = 21;
static constexpr int CAM_SDA = 8;
static constexpr int CAM_SCL = 7;
static constexpr uint8_t IO_EXTENSION_ADDRESS = 0x24;
static constexpr uint8_t IO_EXTENSION_MODE_REGISTER = 0x02;
static constexpr uint8_t IO_EXTENSION_OUTPUT_REGISTER = 0x03;
static constexpr uint8_t CAMERA_POWER_ENABLE_PIN = 6;

// ESP-NOW broadcasts guidance on channel 6. No camera-to-rover UART wires.
static const uint8_t kBroadcast[] = {0xff,0xff,0xff,0xff,0xff,0xff};
static constexpr uint8_t kRadioChannel = 6;
static bool radioReady = false;
static constexpr uint32_t FRAME_PERIOD_MS = 120;

static uint16_t nextSequence = 0;
static uint32_t lastFrameMs = 0;
static bool cameraReady = false;

static bool enableBoardCameraPower() {
  if (!Wire.begin(CAM_SDA, CAM_SCL, 100000)) {
    Serial.println("Board I2C init failed; camera power expander unavailable");
    return false;
  }

  // Waveshare's IO extension exposes camera-board power control on IO6.
  Wire.beginTransmission(IO_EXTENSION_ADDRESS);
  Wire.write(IO_EXTENSION_MODE_REGISTER);
  Wire.write(0xFF); // Configure all expander pins as outputs, as in Waveshare's example.
  if (Wire.endTransmission() != 0) {
    Serial.println("Camera I/O expander mode write failed");
    return false;
  }

  Wire.beginTransmission(IO_EXTENSION_ADDRESS);
  Wire.write(IO_EXTENSION_OUTPUT_REGISTER);
  Wire.write(static_cast<uint8_t>(1U << CAMERA_POWER_ENABLE_PIN));
  if (Wire.endTransmission() != 0) {
    Serial.println("Camera power enable write failed");
    return false;
  }
  delay(20);
  return true;
}

static bool initCamera() {
  if (!enableBoardCameraPower()) return false;
  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = CAM_D0;
  config.pin_d1 = CAM_D1;
  config.pin_d2 = CAM_D2;
  config.pin_d3 = CAM_D3;
  config.pin_d4 = CAM_D4;
  config.pin_d5 = CAM_D5;
  config.pin_d6 = CAM_D6;
  config.pin_d7 = CAM_D7;
  config.pin_xclk = CAM_XCLK;
  config.pin_pclk = CAM_PCLK;
  config.pin_vsync = CAM_VSYNC;
  config.pin_href = CAM_HREF;
  config.pin_sccb_sda = CAM_SDA;
  config.pin_sccb_scl = CAM_SCL;
  config.pin_pwdn = -1;
  config.pin_reset = -1;
  config.xclk_freq_hz = 16000000;
  config.pixel_format = PIXFORMAT_RGB565;
  config.frame_size = FRAMESIZE_QVGA;
  config.fb_count = 1;
  config.grab_mode = CAMERA_GRAB_LATEST;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.jpeg_quality = 12;

  const esp_err_t result = esp_camera_init(&config);
  if (result != ESP_OK) {
    Serial.printf("Camera init failed: 0x%X\n", static_cast<unsigned>(result));
    return false;
  }
  sensor_t* sensor = esp_camera_sensor_get();
  if (sensor) {
    sensor->set_framesize(sensor, FRAMESIZE_QVGA);
    sensor->set_hmirror(sensor, 0);
    sensor->set_vflip(sensor, 0);
  }
  return true;
}

static uint16_t clampPermille(float value) {
  if (value < 0.0f) return 0;
  if (value > 1000.0f) return 1000;
  return static_cast<uint16_t>(value + 0.5f);
}

static VisionSummary inspectFrame(const camera_fb_t* frame) {
  VisionSummary result;
  if (!frame || frame->format != PIXFORMAT_RGB565 || frame->width < 32 || frame->height < 32) return result;

  // Sample the lower 58% of the frame, skipping pixels to keep inference light.
  const uint32_t xStart = frame->width / 12;
  const uint32_t xEnd = frame->width - xStart;
  const uint32_t yStart = frame->height * 42 / 100;
  const uint32_t yEnd = frame->height * 94 / 100;
  uint32_t counts[3] = {0, 0, 0};
  uint32_t samples[3] = {0, 0, 0};

  for (uint32_t y = yStart; y < yEnd; y += 2) {
    for (uint32_t x = xStart; x < xEnd; x += 2) {
      const uint32_t index = (y * frame->width + x) * 2;
      // Espressif's RGB565 camera frames are MSB-first (big-endian) by default.
      const uint16_t pixel = (static_cast<uint16_t>(frame->buf[index]) << 8) |
                             static_cast<uint16_t>(frame->buf[index + 1]);
      const uint8_t red = static_cast<uint8_t>(((pixel >> 11) & 0x1F) * 255 / 31);
      const uint8_t green = static_cast<uint8_t>(((pixel >> 5) & 0x3F) * 255 / 63);
      const uint8_t blue = static_cast<uint8_t>((pixel & 0x1F) * 255 / 31);
      const uint8_t zone = x < frame->width * 38 / 100 ? 0 : (x > frame->width * 62 / 100 ? 2 : 1);
      ++samples[zone];
      if (green > 38 && green > red * 1.12f && green > blue * 1.05f) ++counts[zone];
    }
  }

  const uint32_t greenTotal = counts[0] + counts[1] + counts[2];
  const uint32_t sampleTotal = samples[0] + samples[1] + samples[2];
  if (sampleTotal == 0 || samples[0] == 0 || samples[1] == 0 || samples[2] == 0) return result;

  const float left = static_cast<float>(counts[0]) / samples[0];
  const float center = static_cast<float>(counts[1]) / samples[1];
  const float right = static_cast<float>(counts[2]) / samples[2];
  const float total = static_cast<float>(greenTotal) / sampleTotal;
  result.greenPermille = static_cast<uint16_t>(clampPermille(total * 1000.0f));

  // More foliage on the left means the corridor center is to the right (positive steering).
  const float sideDifference = left - right;
  const float balance = (left + right + 0.04f);
  const float normalized = sideDifference / balance;
  float steering = normalized * 850.0f;
  if (steering < -1000.0f) steering = -1000.0f;
  if (steering > 1000.0f) steering = 1000.0f;
  result.steering = static_cast<int16_t>(steering);

  // Confidence is high only when foliage exists at the sides and the center remains open.
  const float sideSupport = (left < right ? left : right);
  const float centerClear = 1.0f - center;
  float confidence = (sideSupport * 1200.0f) + (centerClear * 280.0f) + (total * 160.0f);
  if (center > 0.55f) confidence *= 0.25f;
  if (total < 0.015f) confidence = 0.0f;
  result.confidence = clampPermille(confidence);
  return result;
}

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(kRadioChannel, WIFI_SECOND_CHAN_NONE);
  radioReady = esp_now_init() == ESP_OK;
  if (radioReady) {
    esp_now_peer_info_t peer = {};
    memcpy(peer.peer_addr, kBroadcast, 6);
    peer.channel = kRadioChannel;
    peer.encrypt = false;
    radioReady = esp_now_add_peer(&peer) == ESP_OK;
  }
  Serial.printf("Camera MAC: %s; ESP-NOW %s\n", WiFi.macAddress().c_str(), radioReady ? "ready" : "FAILED");
  delay(300);
  cameraReady = initCamera();
  Serial.println(cameraReady ? "GreenGuard path sensor ready" : "GreenGuard path sensor stopped: camera unavailable");
}

void loop() {
  if (!cameraReady) {
    delay(100);
    return;
  }
  const uint32_t now = millis();
  if (static_cast<uint32_t>(now - lastFrameMs) < FRAME_PERIOD_MS) return;
  lastFrameMs = now;

  camera_fb_t* frame = esp_camera_fb_get();
  if (!frame) return;
  const VisionSummary vision = inspectFrame(frame);
  // Preview is pull-based: the laptop requests one JPEG with 'F'.
  // ESP-NOW and image inference continue to run while no preview is requested.
  bool previewRequested = false;
  while (Serial.available()) if (Serial.read() == 'F') previewRequested = true;
  if (previewRequested) {
    uint8_t* jpeg = nullptr;
    size_t length = 0;
    if (frame2jpg(frame, 70, &jpeg, &length) && jpeg && length <= 200000) {
      Serial.printf("GGFRAME,%u,%u,%u,%d,%u,%u\n",
                    static_cast<unsigned>(length), static_cast<unsigned>(frame->width),
                    static_cast<unsigned>(frame->height), vision.steering,
                    vision.confidence, vision.greenPermille);
      Serial.write(jpeg, length);
    } else {
      Serial.println("GGFRAME_ERROR");
    }
    if (jpeg) free(jpeg);
  }
  esp_camera_fb_return(frame);

  ggwire::Guidance output;
  output.sequence = nextSequence++;
  output.steering = vision.steering;
  output.confidence = vision.confidence;
  output.greenPermille = vision.greenPermille;
  char encoded[64];
  if (ggwire::encode(output, encoded, sizeof(encoded))) {
    if (radioReady) esp_now_send(kBroadcast, reinterpret_cast<const uint8_t*>(encoded), strlen(encoded));
    Serial.printf("seq=%u steer=%d conf=%u green=%u\n", output.sequence, output.steering,
                  output.confidence, output.greenPermille);
  }
}
