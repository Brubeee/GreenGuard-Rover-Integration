#include "../common/guidance_wire.h"
#include <cassert>
#include <cstring>
#include <cstdio>
int main() {
  ggwire::Guidance in; in.sequence=65535; in.steering=-450; in.confidence=801; in.greenPermille=650;
  char buf[64]; assert(ggwire::encode(in,buf,sizeof buf));
  ggwire::Guidance out; assert(ggwire::parse(buf,out));
  assert(out.sequence==in.sequence && out.steering==in.steering && out.confidence==in.confidence && out.greenPermille==in.greenPermille);
  assert(ggwire::newerSequence(0,65535)); assert(!ggwire::newerSequence(65535,0)); assert(!ggwire::newerSequence(3,3));
  assert(ggwire::encode(in,buf,sizeof buf)); buf[5] = buf[5] == '1' ? '2' : '1'; assert(!ggwire::parse(buf,out));
  in.confidence=1001; assert(!ggwire::encode(in,buf,sizeof buf));
  puts("Guidance checksum, sequence wrap, ranges and corruption checks passed");
}
