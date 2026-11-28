#pragma once

// GreenGuard Waveshare-camera -> NodeMCU guidance wire format.
// Frame: GG1,<seq>,<steering -1000..1000>,<confidence 0..1000>,<green 0..1000>,<CRC16>\n
// CRC16/CCITT-FALSE covers the payload through the comma before the CRC.

#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace ggwire {

struct Guidance {
  uint16_t sequence = 0;
  int16_t steering = 0;       // Positive means steer right.
  uint16_t confidence = 0;
  uint16_t greenPermille = 0; // Green vegetation pixels in the lower ROI.
};

inline uint16_t crc16(const char* data, size_t length) {
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < length; ++i) {
    crc ^= static_cast<uint16_t>(static_cast<uint8_t>(data[i])) << 8;
    for (uint8_t bit = 0; bit < 8; ++bit) {
      crc = (crc & 0x8000) ? static_cast<uint16_t>((crc << 1) ^ 0x1021)
                           : static_cast<uint16_t>(crc << 1);
    }
  }
  return crc;
}

inline bool newerSequence(uint16_t candidate, uint16_t previous) {
  const uint16_t delta = static_cast<uint16_t>(candidate - previous);
  return delta > 0 && delta < 32768;
}

inline bool encode(const Guidance& frame, char* output, size_t capacity) {
  if (!output || capacity < 32 || frame.steering < -1000 || frame.steering > 1000 ||
      frame.confidence > 1000 || frame.greenPermille > 1000) return false;
  const int count = snprintf(output, capacity, "GG1,%u,%d,%u,%u,",
                             static_cast<unsigned>(frame.sequence),
                             static_cast<int>(frame.steering),
                             static_cast<unsigned>(frame.confidence),
                             static_cast<unsigned>(frame.greenPermille));
  if (count <= 0 || static_cast<size_t>(count + 6) >= capacity) return false;
  const uint16_t checksum = crc16(output, static_cast<size_t>(count));
  const int tail = snprintf(output + count, capacity - static_cast<size_t>(count), "%04X\n", checksum);
  return tail == 5;
}

inline bool parse(char* line, Guidance& frame) {
  if (!line) return false;
  size_t length = strlen(line);
  while (length && (line[length - 1] == '\n' || line[length - 1] == '\r')) line[--length] = '\0';
  if (!length || length > 64) return false;
  char* lastComma = strrchr(line, ',');
  if (!lastComma || strlen(lastComma + 1) != 4) return false;
  char* end = nullptr;
  const unsigned long suppliedCrc = strtoul(lastComma + 1, &end, 16);
  if (!end || *end != '\0' || suppliedCrc > 0xFFFF) return false;
  const size_t covered = static_cast<size_t>(lastComma - line) + 1;
  if (crc16(line, covered) != static_cast<uint16_t>(suppliedCrc)) return false;

  *lastComma = '\0';
  char* save = nullptr;
  char* fields[5] = {};
  size_t fieldCount = 0;
  for (char* token = strtok_r(line, ",", &save); token && fieldCount < 5;
       token = strtok_r(nullptr, ",", &save)) fields[fieldCount++] = token;
  if (fieldCount != 5 || strcmp(fields[0], "GG1") != 0) return false;

  char* parseEnd = nullptr;
  const unsigned long seq = strtoul(fields[1], &parseEnd, 10);
  if (!parseEnd || *parseEnd || seq > 65535) return false;
  const long steering = strtol(fields[2], &parseEnd, 10);
  if (!parseEnd || *parseEnd || steering < -1000 || steering > 1000) return false;
  const unsigned long confidence = strtoul(fields[3], &parseEnd, 10);
  if (!parseEnd || *parseEnd || confidence > 1000) return false;
  const unsigned long green = strtoul(fields[4], &parseEnd, 10);
  if (!parseEnd || *parseEnd || green > 1000) return false;

  frame.sequence = static_cast<uint16_t>(seq);
  frame.steering = static_cast<int16_t>(steering);
  frame.confidence = static_cast<uint16_t>(confidence);
  frame.greenPermille = static_cast<uint16_t>(green);
  return true;
}

}  // namespace ggwire
