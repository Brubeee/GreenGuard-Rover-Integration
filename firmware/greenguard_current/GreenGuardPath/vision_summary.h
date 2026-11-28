#pragma once
#include <stdint.h>
struct VisionSummary {
  uint16_t greenPermille = 0;
  uint16_t confidence = 0;
  int16_t steering = 0;
};

