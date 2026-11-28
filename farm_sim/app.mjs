import {analyzeRGB565} from './path-algorithm.mjs';
const $=id=>document.getElementById(id), field=$('farm').getContext('2d'), cam=$('cam').getContext('2d',{willReadFrequently:true});
const length=25, originLat=23.04, originLon=72.51, scale=14.4;
let spacing=0.75, plantSpacing=0.20, sunHour=12;
let sim={x:0,y:0,heading:0,running:false,elapsed:0,travel:0,frame:null,lastGps:-1,gps:null,phone:null,logs:[],done:false,pass:1,waiting:false}, previous=0;
function log(t){sim.logs.unshift('['+sim.elapsed.toFixed(1)+'s] '+t);sim.logs.length=Math.min(7,sim.logs.length);$('log').textContent=sim.logs.join('\n')}
function reset(){sim={x:0,y:0,heading:0,running:false,elapsed:0,travel:0,frame:null,lastGps:-1,gps:null,phone:null,logs:[],done:false,pass:1,waiting:false};['faultCam','faultBle','faultGps'].forEach(i=>$(i).checked=false);log('Simulation ready. No hardware connected.');draw();updateUI()}
$('start').onclick=()=>{if(sim.done||sim.waiting)return; if($('faultCam').checked||$('faultBle').checked){log('Start blocked: simulated connection fault.');return} sim.running=true;log('Mission started using simulation-only motion policy.')};
$('confirm').onclick=()=>{if(!sim.waiting||$('faultCam').checked||$('faultBle').checked)return;sim.waiting=false;sim.pass=2;sim.running=true;log('Operator confirmed virtual reverse pass.');};
$('pause').onclick=()=>{sim.running=false;log('Mission paused; simulated wheels stopped.')};$('reset').onclick=reset;
['faultCam','faultBle','faultGps'].forEach(id=>$(id).onchange=()=>{let enabled=$(id).checked;log((enabled?'Fault injected: ':'Fault cleared: ')+({faultCam:'camera link',faultBle:'phone link',faultGps:'rover GPS'}[id]));if(id==='faultGps')updateGps();if(enabled&&id!=='faultGps'&&sim.running){sim.running=false;log('Simulation stopped due to link loss.')}updateUI()});
function conditions(){spacing=Number($('rowSpacing').value);plantSpacing=Number($('plantSpacing').value);sunHour=Number($('sunTime').value);$('rowValue').textContent=spacing.toFixed(2)+' m';$('plantValue').textContent=plantSpacing.toFixed(2)+' m';$('sunValue').textContent=String(sunHour).padStart(2,'0')+':00';$('density').textContent='Plant density: approximately '+Math.round(10000/(spacing*plantSpacing)).toLocaleString()+' plants/ha';}
['rowSpacing','plantSpacing','sunTime'].forEach(id=>$(id).addEventListener('input',()=>{conditions();draw();updateUI()}));
function forward(){
 cam.fillStyle='#9ec1cb';cam.fillRect(0,0,320,90);cam.fillStyle='#809d6d';cam.fillRect(0,70,320,28);
 cam.fillStyle='#725335';cam.fillRect(0,90,320,150);
 for(let z=Math.max(7,Math.round(3.4/plantSpacing));z>=1;z--){let p=1/(z*plantSpacing/0.2+1), horizon=91, yy=horizon+Math.min(147,400*p), width=220*p, shift=-sim.x*150*p-sim.heading*140, center=160+shift;
 for(let side of [-1,1]) {let xx=center+side*(12+width*.95*spacing/.75), height=Math.max(3,115*p), leaf=Math.max(2,37*p);cam.fillStyle=(z%3===0?'#3f882d':'#4b9932');cam.fillRect(xx-1,yy-height,2,height);cam.beginPath();cam.ellipse(xx-side*leaf*.37,yy-height*.64,leaf,height*.14,side*.42,0,Math.PI*2);cam.ellipse(xx+side*leaf*.35,yy-height*.8,leaf*.8,height*.13,-side*.5,0,Math.PI*2);cam.fill();}
 }
 let brightness=0.35+0.65*Math.max(0,Math.sin(Math.PI*(sunHour-6)/12));cam.fillStyle='rgba(0,0,0,'+(1-brightness)+')';cam.fillRect(0,0,320,240);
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
 for(let y=0;y<h;y+=22){field.strokeStyle='rgba(220,175,115,.06)';field.beginPath();field.moveTo(0,y);field.lineTo(w,y);field.stroke()}
 // Geometry uses one common metre-to-pixel scale on both axes.
 for(let row=-6;row<=6;row++){let xx=cx+(row*spacing-spacing/2-sim.x)*ppm;field.fillStyle='rgba(23,50,17,.4)';field.fillRect(xx-9,0,18,h);
 for(let n=0;n<=Math.floor(length/plantSpacing);n++){let yy=ry-(n*plantSpacing-sim.y)*ppm;if(yy<0||yy>h)continue;field.fillStyle=(n+row)%3===0?'#64a93a':'#48812f';field.beginPath();field.ellipse(xx,yy,6,6,0,0,Math.PI*2);field.fill();field.fillStyle='#8ecf51';field.fillRect(xx-1,yy-4,2,8)}}
 let rx=cx;field.save();field.translate(rx,ry);field.rotate(sim.heading);field.fillStyle='#e8f876';field.fillRect(-10,-17,20,34);field.fillStyle='#233a25';field.fillRect(-6,-18,12,6);field.fillStyle='#121b0f';for(let x of [-13,9])for(let y of [-14,8])field.fillRect(x,y,4,10);field.restore();
 if(sim.gps){field.fillStyle='#67cafa';field.beginPath();field.arc(rx+7,ry+4,4,0,7);field.fill()}if(sim.phone){field.fillStyle='#ff9fc4';field.beginPath();field.arc(rx-7,ry+4,4,0,7);field.fill()}
 field.fillStyle='#e4f4d9';field.font='14px system-ui';field.fillText('VIRTUAL MAIZE · '+spacing.toFixed(2)+' m ROWS × '+plantSpacing.toFixed(2)+' m PLANTS · VIEW FOLLOWS ROVER',20,30);field.fillText('1 m',w-80,h-18);field.fillRect(w-135,h-27,100,3);
}
function updateUI(){
 let f=sim.frame, lost=$('faultCam').checked;let label=sim.done?'ROW COMPLETE':sim.waiting?'AWAITING CONFIRMATION':sim.running?'SIMULATING':'STOPPED';
 $('state').textContent=label;$('confirm').disabled=!sim.waiting;$('mission').textContent=sim.done?'Two passes complete':sim.waiting?'Confirm return':sim.running?(sim.pass===1?'Forward pass':'Reverse pass'):'Stopped';
 $('distance').textContent=sim.y.toFixed(2)+' m / 25 m';$('steering').textContent=f&&!lost?f.steering+' / 1000':'No data';$('confidence').textContent=f&&!lost?f.confidence+' / 1000':'No data';$('green').textContent=f&&!lost?(f.greenPermille/10).toFixed(1)+'%':'No data';
 $('sonar').textContent=Math.max(0,spacing/2+sim.x).toFixed(2)+' m / '+Math.max(0,spacing/2-sim.x).toFixed(2)+' m (ideal geometry)';
 $('imu').textContent=(sim.heading*180/Math.PI).toFixed(1)+'° (sim)';$('wheel').textContent=sim.running?'0.10 / 0.10 m/s (approx)':'0 / 0 m/s';
 $('cameraLink').textContent=lost?'LOST':'SIMULATED';$('bleLink').textContent=$('faultBle').checked?'LOST':'SIMULATED';$('gpsLink').textContent=$('faultGps').checked?'NO FIX':'SIMULATED';
 $('roverGps').textContent=coord(sim.gps);$('phoneGps').textContent=coord(sim.phone);let d=offset();$('separation').textContent=d===null?'Unavailable':d.toFixed(1)+' m (sim)';
}
function tick(ts){
 if(!previous)previous=ts;let dt=Math.min((ts-previous)/1000,.1);previous=ts;
 if(sim.running){sim.elapsed+=dt;sim.y=Math.max(0,Math.min(length,sim.y+dt*0.8*(sim.pass===1?1:-1))); if(sim.pass===1&&sim.y>=length){sim.running=false;sim.waiting=true;log('Virtual row end reached. Awaiting operator confirmation for return.')}else if(sim.pass===2&&sim.y<=0){sim.running=false;sim.done=true;log('Virtual return complete; simulated mission stopped.')}}
 if(Math.floor(sim.elapsed)!==sim.lastGps){sim.lastGps=Math.floor(sim.elapsed);updateGps()}
 if(!$('faultCam').checked)sim.frame=forward();else{cam.fillStyle='#111';cam.fillRect(0,0,320,240);cam.fillStyle='#fff';cam.font='18px sans-serif';cam.fillText('SIMULATED CAMERA LOSS',35,120)}
 draw();updateUI();requestAnimationFrame(tick)
}
conditions();reset();updateGps();requestAnimationFrame(tick);

$('classify').onclick=async()=>{let file=$('leafFile').files[0];if(!file){$('result').textContent='Choose a maize leaf photo first.';return}let b=$('classify');b.disabled=true;$('result').textContent='Loading and running the model locally…';try{let {classifySelectedPlant}=await import('./plant-model.mjs');let r=await classifySelectedPlant({photoBlob:file,plantId:'maize'});$('result').textContent=r.classLabel+' · model score '+(r.confidence*100).toFixed(1)+'% (not a diagnosis)';log('User-supplied photo analyzed with the actual model.')}catch(e){$('result').textContent='Photo analysis unavailable: '+e.message}finally{b.disabled=false}};
