#pragma once
#include <stdint.h>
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

