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
 cam.strokeStyle='rgba(220,255,170,.46)';cam.lineWidth=1;cam.strokeRect(26,101,268,125);cam.beginPath();cam.moveTo(160,105);cam.lineTo(160,220);cam.moveTo(150,162);cam.lineTo(170,162);cam.stroke();
 cam.fillStyle='rgba(8,22,13,.7)';cam.fillRect(0,224,320,16);cam.fillStyle='#dbf5c4';cam.font='9px monospace';cam.fillText('SYNTHETIC FEED   |   ROI 42–94%   |   RGB565',8,235);
 return a
}
function geo(x,y){return {lat:originLat+y/111320,lon:originLon+x/(111320*Math.cos(originLat*Math.PI/180))}}
function updateGps(){let t=sim.elapsed;let a=geo(sim.x+0.65*Math.sin(t*.43),sim.y+1.0*Math.cos(t*.27));let b=geo(sim.x+1.4*Math.sin(t*.37+1.1),sim.y+1.7*Math.cos(t*.31+.7));sim.gps=$('faultGps').checked?null:a;sim.phone=b}
function coord(v){return v?v.lat.toFixed(6)+', '+v.lon.toFixed(6):'No fix'}
function offset(){if(!sim.gps||!sim.phone)return null;let dy=(sim.gps.lat-sim.phone.lat)*111320,dx=(sim.gps.lon-sim.phone.lon)*111320*Math.cos(originLat*Math.PI/180);return Math.hypot(dx,dy)}
function draw(){
 const w=850,h=520,ppm=100,cx=425,ry=295;
 const soil=field.createLinearGradient(0,0,w,h);soil.addColorStop(0,'#4f4930');soil.addColorStop(.45,'#554530');soil.addColorStop(1,'#3c3927');field.fillStyle=soil;field.fillRect(0,0,w,h);
 // Texture is procedural and decorative, not a physical soil model.
 for(let i=0;i<1450;i++){let xx=(i*91.37)%w,yy=(i*71.53+sim.y*100)%h;field.fillStyle=i%3?'rgba(16,22,10,.15)':'rgba(225,194,136,.10)';field.fillRect(xx,yy,1+i%3,1+i%2)}
 for(let row=-6;row<=6;row++){
   field.lineWidth=18;field.strokeStyle='rgba(18,27,12,.23)';field.beginPath();
   for(let j=0;j<=30;j++){let worldY=sim.y+(ry-j*h/30)/ppm,xx=cx+(rowCenter(worldY)+row*spacing-spacing/2-sim.x)*ppm;if(j===0)field.moveTo(xx,0);else field.lineTo(xx,j*h/30)}field.stroke();
   field.lineWidth=1;field.strokeStyle='rgba(176,147,92,.14)';field.stroke();
   for(let n=0;n<=Math.floor(length/plantSpacing);n++){
     let yy=ry-(n*plantSpacing-sim.y)*ppm;if(yy<-18||yy>h+18)continue;
     let xx=cx+(rowCenter(n*plantSpacing)+row*spacing-spacing/2-sim.x)*ppm+1.5*Math.sin(n*1.7+row*2);
     let turn=(n*2.37+row*.81), sz=7+(n%4)*.75;
     field.fillStyle='rgba(8,17,5,.30)';field.beginPath();field.ellipse(xx+4,yy+5,sz*1.35,sz*.8,0,0,Math.PI*2);field.fill();
     field.save();field.translate(xx,yy);field.rotate(turn);
     let colors=['#467d34','#609c40','#3f7734','#83b75d'];for(let leaf=0;leaf<4;leaf++){field.rotate(Math.PI/2);field.fillStyle=colors[(n+row+leaf+100)%4];field.beginPath();field.ellipse(0,-sz*.47,sz*.30,sz*.95,.13,0,Math.PI*2);field.fill()}
     field.fillStyle='#b2cb79';field.beginPath();field.arc(0,0,1.4,0,7);field.fill();field.restore();
   }
 }
 const vignette=field.createRadialGradient(cx,ry,95,cx,ry,590);vignette.addColorStop(0,'rgba(6,18,6,0)');vignette.addColorStop(1,'rgba(6,18,6,.30)');field.fillStyle=vignette;field.fillRect(0,0,w,h);
 // Rover is an illustrative icon, not a CAD-accurate render.
 field.save();field.translate(cx,ry);field.rotate(sim.heading);
 field.fillStyle='rgba(0,0,0,.3)';field.beginPath();field.ellipse(4,8,25,32,0,0,7);field.fill();
 for(let x of [-21,15])for(let y of [-23,9]){field.fillStyle='#111b14';field.beginPath();field.roundRect(x,y,8,16,3);field.fill();field.fillStyle='#61735f';field.fillRect(x+2,y+3,4,2);field.fillRect(x+2,y+8,4,2)}
 field.fillStyle='#7ca25d';field.beginPath();field.roundRect(-17,-27,34,54,8);field.fill();field.fillStyle='#d9e2bf';field.beginPath();field.roundRect(-14,-24,28,43,5);field.fill();
 field.fillStyle='#31483a';field.beginPath();field.roundRect(-9,-17,18,16,3);field.fill();field.fillStyle='#b1dc73';field.fillRect(-6,-14,12,8);
 field.fillStyle='#50634a';field.fillRect(-10,5,20,11);field.fillStyle='#c5d98a';field.fillRect(-7,8,14,3);
 field.fillStyle='#15261c';field.beginPath();field.roundRect(-6,-31,12,6,2);field.fill();field.fillStyle='#68d9bc';field.beginPath();field.arc(0,-28,2,0,7);field.fill();
 field.fillStyle='#f1f4dc';field.font='bold 4px system-ui';field.textAlign='center';field.fillText('GREEN GUARD',0,21);field.restore();field.textAlign='start';
 function marker(gps,color){if(!gps)return;let dx=(gps.lon-originLon)*111320*Math.cos(originLat*Math.PI/180)-sim.x,dy=(gps.lat-originLat)*111320-sim.y;let x=cx+dx*ppm,y=ry-dy*ppm;if(x<0||x>w||y<0||y>h)return;field.fillStyle=color+'33';field.beginPath();field.arc(x,y,12,0,7);field.fill();field.strokeStyle=color;field.lineWidth=2;field.beginPath();field.arc(x,y,5,0,7);field.stroke();field.fillStyle=color;field.beginPath();field.arc(x,y,2,0,7);field.fill()}
 marker(sim.gps,'#70c8f2');marker(sim.phone,'#ff9cc5');
 field.fillStyle='rgba(9,24,13,.77)';field.beginPath();field.roundRect(16,14,350,32,7);field.fill();field.fillStyle='#e8f6db';field.font='bold 10px system-ui';field.fillText('FIELD 01  /  '+spacing.toFixed(2)+' m ROWS  /  '+plantSpacing.toFixed(2)+' m PLANTS',29,34);
 field.fillStyle='rgba(8,22,12,.7)';field.beginPath();field.roundRect(w-154,16,138,31,6);field.fill();field.strokeStyle='#e9f5df';field.lineWidth=2;field.beginPath();field.moveTo(w-142,34);field.lineTo(w-42,34);field.stroke();field.fillStyle='#e9f5df';field.fillText('1 m',w-36,37);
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
