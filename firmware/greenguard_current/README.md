# GreenGuard firmware — work in progress

**Do not drive the rover with this snapshot.** Motor output is locked off by
`AUTONOMY_RELEASE_ENABLED = false`. The ESP-NOW, MPU6050, BLE coexistence,
GPS and driver have not been compiled or tested on the actual boards.
The previous row-gap and reversing algorithm is not validated and must not
be enabled merely by changing the flag. A disconnected HC-SR04 can look like
a no-echo result in the old implementation. Ultrasonic pin assignments remain
unconfirmed and sampling is disabled.

## Current proposed wiring

| Function | ESP32 NodeMCU GPIO | Notes |
| --- | --- | --- |
| SmartElex PWM1 | 25 | Proposed; check 10D mode and wiring before connecting |
| SmartElex DIR1 | 26 | Proposed |
| SmartElex PWM2 | 27 | Proposed |
| SmartElex DIR2 | 14 | Proposed |
| GPS TX to ESP32 RX | 16 | From supplied snapshot; verify actual wiring |
| GPS RX from ESP32 TX | 17 | From supplied snapshot; verify actual wiring |
| MPU6050 SDA | 21 | Proposed; confirm actual board wiring and 3.3 V logic |
| MPU6050 SCL | 22 | Proposed; confirm actual board wiring and 3.3 V logic |
| HC-SR04s | Unconfirmed | No live sampling; ECHO needs 5 V to 3.3 V level conversion |

The motor driver and controller need a common signal ground. Confirm the
SmartElex jumper and input modes against the exact driver manual with motor
power disconnected. A fully charged 3S battery reaches 12.6 V; do not exceed
the motor rating. The switch/fuse and motor-power circuit need independent
review. A phone Stop command is not an emergency power disconnect.

## Camera link

Both boards use ESP-NOW on Wi-Fi channel 6; no UART signal cables are needed.
Upload the camera sketch, read its station MAC from the 115200 baud serial
monitor, and enter it in `kCameraMac` in the rover sketch. The zero default
rejects every packet. The receiver uses checksums and sequence numbers;
reboot both boards together after a camera reboot. Messages are broadcast
unencrypted: the MAC and CRC are **not authentication**. Do not use this
radio link to authorize motion without a security and safety design review.

The IMU produces raw readings on the rover serial monitor only. It is not yet
used to supervise motion or transmitted to the phone. GPS and the existing
BLE status path are retained, but not hardware tested. The camera uses the
original simple three-zone estimator, not the later experimental row tracker.

## Build and tests

The sketches target Arduino ESP32 3.2.0. For the NodeMCU select ESP32 Dev Module and the Huge APP partition scheme (3 MB application, no OTA), for a board with at least 4 MB flash. The default 1.3 MB application partition is too small. For the camera select ESP32S3 Dev Module with OPI PSRAM and USB CDC on boot. Physical devices are required for commissioning. With motor power
disconnected, validate board power, serial output, GPS, IMU, camera MAC and
ESP-NOW reception, then BLE connection and loss behavior. Do not change the
motion gate during these tests.
