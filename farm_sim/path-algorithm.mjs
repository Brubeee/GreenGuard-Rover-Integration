// JavaScript port of GreenGuardPath.ino's 3-zone RGB565 estimator.
export function analyzeRGB565(rgba,width,height){
 let counts=[0,0,0], samples=[0,0,0];
 const xs=Math.floor(width/12), xe=width-xs, ys=Math.floor(height*42/100), ye=Math.floor(height*94/100);
 for(let y=ys;y<ye;y+=2)for(let x=xs;x<xe;x+=2){
  let i=(y*width+x)*4;
  let pixel=((rgba[i]>>3)<<11)|((rgba[i+1]>>2)<<5)|(rgba[i+2]>>3);
  let r=Math.floor(((pixel>>11)&31)*255/31),g=Math.floor(((pixel>>5)&63)*255/63),b=Math.floor((pixel&31)*255/31);
  let z=x<Math.floor(width*38/100)?0:x>Math.floor(width*62/100)?2:1;samples[z]++;
  if(g>38&&g>r*1.12&&g>b*1.05)counts[z]++;
 }
 let n=samples.reduce((a,b)=>a+b,0);if(!n||samples.some(x=>!x))return {steering:0,confidence:0,greenPermille:0};
 let [left,center,right]=counts.map((c,i)=>c/samples[i]), total=counts.reduce((a,b)=>a+b,0)/n;
 let steering=Math.trunc(Math.max(-1000,Math.min(1000,(left-right)/(left+right+0.04)*850)));
 let conf=Math.min(left,right)*1200+(1-center)*280+total*160;if(center>0.55)conf*=0.25;if(total<0.015)conf=0;
 return {steering,confidence:Math.round(Math.max(0,Math.min(1000,conf))),greenPermille:Math.round(Math.max(0,Math.min(1000,total*1000)))};
}
