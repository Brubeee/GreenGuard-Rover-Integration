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

Maize baseline: 0.75 m row spacing and 0.20 m plant spacing, approximately 66,667 plants/hectare (Assam Agricultural University citing ICAR Directorate of Maize Research): https://rkbassam.aau.ac.in/rkbassam.in/httpdocs/maize
These are an example planting configuration, not a measured local field.
Displayed side distances are ideal distances to row centerlines, NOT modeled echoes. Leaf angle, plant geometry and growth affect real ultrasound measurements; an echo model needs actual measurement/calibration: https://www.frontiersin.org/journals/plant-science/articles/10.3389/fpls.2024.1354359/full
\nAdjust row and plant spacing and time of day in Farm conditions. Sunlight is an uncalibrated brightness approximation, not a prediction of actual light conditions. The generated camera image changes, and the estimator then calculates new readings from it.\n