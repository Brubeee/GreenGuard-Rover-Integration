GREEN GUARD FARM SIMULATOR — DEMO BUILD

1. Extract the ZIP.
2. Open the extracted greenguard-farm-sim folder.
3. Click the folder address bar, type cmd, press Enter.
4. Run: py -m http.server 8787
5. Open http://localhost:8787 in Chrome or Edge.

Start mission drives one virtual 25 m row at 8x speed; at the end click Confirm return pass.
Fault checkboxes demonstrate the simulator's simplified stop policy.
The simulated phone GPS and rover GPS are independent generated values, not live sensors.
The camera algorithm is a JavaScript port, fed synthetic pixels. Actual firmware controller, radio, app, physics, sensor noise, and motor output are not run or validated by this simulation.
For actual model inference choose a real maize leaf photo and click Analyze photo.
The whole-photo classifier is not a plant detector or diagnosis.
The real rover firmware remains locked for safety. Do not enable actual motors based on this simulation.
