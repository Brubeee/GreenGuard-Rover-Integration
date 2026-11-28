import {analyzeRGB565} from './path-algorithm.mjs';
import {rowCenter,stepDrive} from './physics.mjs';
const $=id=>document.getElementById(id), field=$('farm').getContext('2d'), cam=$('cam').getContext('2d',{willReadFrequently:true});
const length=25, originLat=23.04, originLon=72.51, scale=14.4;
let spacing=0.75, plantSpacing=0.20, sunHour=12, interval=3, track=0.32, slip=0.10, roughness=0.4;
let sim={x:0,y:0,heading:0,running:false,elapsed:0,travel:0,frame:null,lastGps:-1,gps:null,phone:null,logs:[],done:false,pass:1,waiting:false,left:0,right:0,time:0,count:0,maxIndex:0,nextStop:3,dwellUntil:0,inspection:false}, previous=0;
function log(t){sim.logs.unshift('['+sim.elapsed.toFixed(1)+'s] '+t);sim.logs.length=Math.min(7,sim.logs.length);$('log').textContent=sim.logs.join('\n')}
function reset(){sim={x:0,y:0,heading:0,running:false,elapsed:0,travel:0,frame:null,lastGps:-1,gps:null,phone:null,logs:[],done:false,pass:1,waiting:false,left:0,right:0,time:0,count:0,maxIndex:0,nextStop:3,dwellUntil:0,inspection:false};['faultCam','faultBle','faultGps'].forEach(i=>$(i).checked=false);log('Simulation ready. No hardware connected.');draw();updateUI()}
$('start').onclick=()=>{if(sim.done||sim.waiting)return; if($('faultCam').checked||$('faultBle').checked){log('Start blocked: simulated connection fault.');return} sim.nextStop=Math.max(sim.y+0.001,Math.ceil((sim.y+0.01)/interval)*interval);sim.running=true;log('Camera-guided virtual mission started; physics assumptions are uncalibrated.')};
$('confirm').onclick=()=>{if(!sim.waiting||$('faultCam').checked||$('faultBle').checked)return;sim.waiting=false;sim.pass=2;sim.running=true;log('Operator confirmed virtual reverse pass.');};
$('pause').onclick=()=>{sim.running=false;log('Mission paused; simulated wheels stopped.')};$('reset').onclick=reset;
['faultCam','faultBle','faultGps'].forEach(id=>$(id).onchange=()=>{let enabled=$(id).checked;log((enabled?'Fault injected: ':'Fault cleared: ')+({faultCam:'camera link',faultBle:'phone link',faultGps:'rover GPS'}[id]));if(id==='faultGps')updateGps();if(enabled&&id!=='faultGps'&&sim.running){sim.running=false;log('Simulation stopped due to link loss.')}updateUI()});
function conditions(){spacing=Number($('rowSpacing').value);plantSpacing=Number($('plantSpacing').value);sunHour=Number($('sunTime').value);interval=Number($('interval').value);track=Number($('track').value);slip=Number($('slip').value);roughness=Number($('roughness').value);$('intervalValue').textContent=interval.toFixed(1)+' m';$('trackValue').textContent=track.toFixed(2)+' m';$('slipValue').textContent=Math.round(slip*100)+'%';$('roughValue').textContent=Math.round(roughness*100)+'%';$('rowValue').textContent=spacing.toFixed(2)+' m';$('plantValue').textContent=plantSpacing.toFixed(2)+' m';$('sunValue').textContent=String(sunHour).padStart(2,'0')+':00';$('density').textContent='Plant density: approximately '+Math.round(10000/(spacing*plantSpacing)).toLocaleString()+' plants/ha';}
['rowSpacing','plantSpacing','sunTime','interval','track','slip','roughness'].forEach(id=>$(id).addEventListener('input',()=>{conditions();draw();updateUI()}));
function forward(){
 cam.fillStyle='#9ec1cb';cam.fillRect(0,0,320,90);cam.fillStyle='#809d6d';cam.fillRect(0,70,320,28);
 cam.fillStyle='#725335';cam.fillRect(0,90,320,150);
 for(let i=0;i<90;i++){let x=(i*113+Math.floor(sim.y*13))%320,y=95+(i*47)%140;cam.fillStyle=i%2?'rgba(55,35,18,.22)':'rgba(215,169,96,.17)';cam.fillRect(x,y,2+(i%3),1+(i%2))}

 for(let z=Math.max(7,Math.round(3.4/plantSpacing));z>=1;z--){let p=1/(z*plantSpacing/0.2+1), horizon=91, yy=horizon+Math.min(147,400*p), width=220*p, lookahead=z*plantSpacing, shift=(rowCenter(sim.y+lookahead)-sim.x)*150*p-sim.heading*140, center=160+shift;
 for(let side of [-1,1]) {let xx=center+side*(12+width*.95*spacing/.75), height=Math.max(3,115*p), leaf=Math.max(2,37*p);cam.fillStyle=(z%3===0?'#3f882d':'#4b9932');cam.fillRect(xx-1,yy-height,2,height);cam.beginPath();cam.ellipse(xx-side*leaf*.37,yy-height*.64,leaf,height*.14,side*.42,0,Math.PI*2);cam.ellipse(xx+side*leaf*.35,yy-height*.8,leaf*.8,height*.13,-side*.5,0,Math.PI*2);cam.fill();}
 }
 let brightness=0.15+0.85*Math.max(0,Math.sin(Math.PI*(sunHour-6)/12));cam.fillStyle='rgba(0,0,0,'+(1-brightness)+')';cam.fillRect(0,0,320,240);
 let d=cam.getImageData(0,0,320,240);let a=analyzeRGB565(d.data,320,240);
 cam.strokeStyle='rgba(234,255,97,.65)';cam.lineWidth=1;cam.strokeRect(26,101,268,125);
 return a
}
function geo(x,y){return {lat:originLat+y/111320,lon:originLon+x/(111320*Math.cos(originLat*Math.PI/180))}}
function updateGps(){let t=sim.elapsed;let a=geo(sim.x+0.65*Math.sin(t*.43),sim.y+1.0*Math.cos(t*.27));let b=geo(sim.x+1.4*Math.sin(t*.37+1.1),sim.y+1.7*Math.cos(t*.31+.7));sim.gps=$('faultGps').checked?null:a;sim.phone=b}
function coord(v){return v?v.lat.toFixed(6)+', '+v.lon.toFixed(6):'No fix'}
function offset(){if(!sim.gps||!sim.phone)return null;let dy=(sim.gps.lat-sim.phone.lat)*111320,dx=(sim.gps.lon-sim.phone.lon)*111320*Math.cos(originLat*Math.PI/180);return Math.hypot(dx,dy)}
function draw(){
 const w=850,h=520,ppm=100,cx=425,ry=295;
 field.fillStyle='#593f28';field.fillRect(0,0,w,h);
 for(let i=0;i<850;i++){let xx=(i*91.37)%w,yy=(i*71.53+sim.y*100)%h;field.fillStyle=i%3?'rgba(20,13,5,.13)':'rgba(239,204,149,.09)';field.fillRect(xx,yy,2+i%3,1+i%2)}
 for(let y=0;y<h;y+=22){field.strokeStyle='rgba(220,175,115,.06)';field.beginPath();field.moveTo(0,y);field.lineTo(w,y);field.stroke()}
 // Geometry uses one common metre-to-pixel scale on both axes.
 for(let row=-6;row<=6;row++){
 for(let n=0;n<=Math.floor(length/plantSpacing);n++){let yy=ry-(n*plantSpacing-sim.y)*ppm;if(yy<0||yy>h)continue;let xx=cx+(rowCenter(n*plantSpacing)+row*spacing-spacing/2-sim.x)*ppm+1.5*Math.sin(n*1.7+row*2);field.fillStyle='rgba(17,45,17,.36)';field.beginPath();field.ellipse(xx+3,yy+4,10,8,0,0,Math.PI*2);field.fill();field.fillStyle=(n+row)%3===0?'#64a93a':'#48812f';field.beginPath();field.ellipse(xx,yy,6,6,0,0,Math.PI*2);field.fill();field.fillStyle='#8ecf51';field.fillRect(xx-1,yy-4,2,8)}}
 let rx=cx;field.save();field.translate(rx,ry);field.rotate(sim.heading);field.fillStyle='#e8f876';field.fillRect(-10,-17,20,34);field.fillStyle='#233a25';field.fillRect(-6,-18,12,6);field.fillStyle='#121b0f';for(let x of [-13,9])for(let y of [-14,8])field.fillRect(x,y,4,10);field.restore();
 if(sim.gps){field.fillStyle='#67cafa';field.beginPath();field.arc(rx+7,ry+4,4,0,7);field.fill()}if(sim.phone){field.fillStyle='#ff9fc4';field.beginPath();field.arc(rx-7,ry+4,4,0,7);field.fill()}
 field.fillStyle='#e4f4d9';field.font='14px system-ui';field.fillText('VIRTUAL MAIZE · '+spacing.toFixed(2)+' m ROWS × '+plantSpacing.toFixed(2)+' m PLANTS · VIEW FOLLOWS ROVER',20,30);field.fillText('1 m',w-80,h-18);field.fillRect(w-135,h-27,100,3);
}
function updateUI(){
 let f=sim.frame, lost=$('faultCam').checked;let label=sim.done?'ROW COMPLETE':sim.waiting?'AWAITING CONFIRMATION':sim.inspection&&sim.running?'INSPECTION STOP':sim.running?'SIMULATING':'STOPPED';
 $('state').textContent=label;$('confirm').disabled=!sim.waiting;$('mission').textContent=sim.done?'Two passes complete':sim.waiting?'Confirm return':sim.running?(sim.inspection?'Stationary inspection':sim.pass===1?'Forward pass':'Reverse pass'):'Stopped';
 $('distance').textContent=sim.y.toFixed(2)+' m / 25 m';$('plantCount').textContent=sim.count+' (simulated ground truth)';$('nextStop').textContent=sim.pass===1?Math.min(25,sim.nextStop).toFixed(1)+' m':'Return pass';$('steering').textContent=f&&!lost?f.steering+' / 1000':'No data';$('confidence').textContent=f&&!lost?f.confidence+' / 1000':'No data';$('green').textContent=f&&!lost?(f.greenPermille/10).toFixed(1)+'%':'No data';
 $('sonar').textContent=Math.max(0,spacing/2+sim.x-rowCenter(sim.y)).toFixed(2)+' m / '+Math.max(0,spacing/2-sim.x+rowCenter(sim.y)).toFixed(2)+' m (ideal geometry)';
 $('imu').textContent=(sim.heading*180/Math.PI).toFixed(1)+'° (sim)';$('wheel').textContent=sim.left.toFixed(2)+' / '+sim.right.toFixed(2)+' m/s';
 $('cameraLink').textContent=lost?'LOST':'SIMULATED';$('bleLink').textContent=$('faultBle').checked?'LOST':'SIMULATED';$('gpsLink').textContent=$('faultGps').checked?'NO FIX':'SIMULATED';
 $('roverGps').textContent=coord(sim.gps);$('phoneGps').textContent=coord(sim.phone);let d=offset();$('separation').textContent=d===null?'Unavailable':d.toFixed(1)+' m (sim)';
}
function tick(ts){
 if(!previous)previous=ts;let dt=Math.min((ts-previous)/1000,.05);previous=ts;
 if(!$('faultCam').checked)sim.frame=forward();else{cam.fillStyle='#111';cam.fillRect(0,0,320,240);cam.fillStyle='#fff';cam.font='18px sans-serif';cam.fillText('SIMULATED CAMERA LOSS',35,120)}
 if(sim.running){
   let step=dt*8; sim.elapsed+=step;
   if(sim.inspection && sim.elapsed>=sim.dwellUntil){sim.inspection=false;sim.nextStop+=interval;log('Inspection pause complete; resuming virtual mission.')}
   let drive=0, steer=0;
   if(!sim.inspection){
      if(sim.frame&&sim.frame.confidence>=320){drive=sim.pass===1?0.27:-0.27;steer=sim.frame.steering; if(sim.pass===2)steer=-steer}
      else{sim.running=false;log('Stopped: virtual camera confidence below firmware threshold.')}
   }
   if(drive!==0){
     // Firmware maps permille commands to a bounded 10–40% per side.
     const clamp=v=>Math.max(0.10,Math.min(0.40,v));
     let left=clamp(.27+steer*0.0006)*.336*Math.sign(drive), right=clamp(.27-steer*0.0006)*.336*Math.sign(drive);
     sim=stepDrive(sim,left,right,step,track,slip,roughness);
     sim.y=Math.max(0,Math.min(length,sim.y));
     if(sim.pass===1){let index=Math.floor(sim.y/plantSpacing);if(index>sim.maxIndex){sim.count+=2*(index-sim.maxIndex);sim.maxIndex=index}}
     if(sim.pass===1&&sim.y>=sim.nextStop&&sim.y<length){sim.inspection=true;sim.dwellUntil=sim.elapsed+8;sim.left=sim.right=0;log('Inspection stop at '+sim.y.toFixed(1)+' m (no actual capture).')}
     if(Math.abs(sim.x-rowCenter(sim.y))>spacing*.48){sim.running=false;sim.left=sim.right=0;log('Stopped: virtual rover reached row edge.')}
     if(sim.pass===1&&sim.y>=length){sim.running=false;sim.waiting=true;sim.left=sim.right=0;log('Virtual row end reached. Awaiting operator confirmation for return.')}
     else if(sim.pass===2&&sim.y<=0){sim.running=false;sim.done=true;sim.left=sim.right=0;log('Virtual return complete; simulated mission stopped.')}
   }else{sim.left=sim.right=0}
 }else{sim.left=sim.right=0}
 if(Math.floor(sim.elapsed)!==sim.lastGps){sim.lastGps=Math.floor(sim.elapsed);updateGps()}
 draw();updateUI();requestAnimationFrame(tick)
}
conditions();reset();updateGps();requestAnimationFrame(tick);

$('classify').onclick=async()=>{let file=$('leafFile').files[0];if(!file){$('result').textContent='Choose a maize leaf photo first.';return}let b=$('classify');b.disabled=true;$('result').textContent='Loading and running the model locally…';try{let {classifySelectedPlant}=await import('./plant-model.mjs');let r=await classifySelectedPlant({photoBlob:file,plantId:'maize'});$('result').textContent=r.classLabel+' · model score '+(r.confidence*100).toFixed(1)+'% (not a diagnosis)';log('User-supplied photo analyzed with the actual model.')}catch(e){$('result').textContent='Photo analysis unavailable: '+e.message}finally{b.disabled=false}};
