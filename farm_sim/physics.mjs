// Planar differential drive approximation; all quantities in SI units.
// This is NOT a rigid-body solver or a calibrated model of GreenGuard.
export function rowCenter(y){ return 0.13*Math.sin(y/4.4)+0.055*Math.sin(y/1.3); }
export function rowSlope(y){ return (0.13/4.4)*Math.cos(y/4.4)+(0.055/1.3)*Math.cos(y/1.3); }
export function stepDrive(s, left, right, dt, track, slip, roughness) {
  if (![left,right,dt,track,slip,roughness].every(Number.isFinite) || dt<0 || track<=0 || slip<0 || slip>0.8) throw new Error('Invalid physical parameters');
  const wheelRate=1-Math.exp(-dt/0.35);
  let leftActual=s.left+(left-s.left)*wheelRate, rightActual=s.right+(right-s.right)*wheelRate;
  // Deterministic irregularity represents unmeasured differential traction.
  let differential=roughness*0.18*Math.sin(s.y*3.1+s.time*1.2);
  let l=leftActual*(1-slip)*Math.max(0,1+differential);
  let r=rightActual*(1-slip)*Math.max(0,1-differential);
  let speed=(l+r)/2, omega=(l-r)/track;
  let angle=s.heading+omega*dt/2;
  return {...s,x:s.x+speed*Math.sin(angle)*dt,y:s.y+speed*Math.cos(angle)*dt,
    heading:Math.max(-1.2,Math.min(1.2,s.heading+omega*dt)),left:leftActual,right:rightActual,time:s.time+dt};
}
