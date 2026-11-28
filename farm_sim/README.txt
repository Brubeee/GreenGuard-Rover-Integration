GREEN GUARD FARM SIMULATOR — EXPERIMENTAL DEMO

Extract ZIP, enter folder, type cmd in the address bar, then run:
py -m http.server 8787
Open http://localhost:8787 in Chrome or Edge.

The camera processes synthetic 320x240 images with a JavaScript port of the Waveshare's 3-zone algorithm. A simplified simulated controller maps guidance to differential wheel speeds, with first-order wheel response and assumed slip, track width and uneven terrain. These dynamics are not calibrated and are NOT a full physics engine or real rover performance validation. A stop occurs when guidance confidence is below threshold, the virtual rover reaches a row edge, or a simulated connection fails.
The initial track width, slip and terrain are adjustable assumptions, not measured hardware properties. A 60mm wheel and the existing 0.336 m/s nominal motor estimate are inherited from the firmware.
Inspection stops use a configurable distance (default 3 m); the stop does not take a real photo. Confirm before the reverse pass.
The 'plants passed' value is exact simulation ground truth based on generated geometry; it does not use a real plant-counting model. GreenGuard's whole-photo classifier does not count plants.
Maize spacing defaults to 0.75 m between rows and 0.20 m between plants (~66,667 plants/ha), an example sourced from Assam Agricultural University citing ICAR: https://rkbassam.aau.ac.in/rkbassam.in/httpdocs/maize
Light is an uncalibrated rendering approximation, not location/weather-based sun simulation. The virtual GPS/phone readings are synthesized, not live sensors.
Side distances are geometric centerline distances; actual HC-SR04 echoes are not modeled or calibrated. Foliage angle and growth influence echoes: https://www.frontiersin.org/journals/plant-science/articles/10.3389/fpls.2024.1354359/full
The real ESP32 controller, phone APK, ESP-NOW and BLE stacks are not run. The real motor release remains disabled.
A photo selected by you can be analyzed by the existing whole-photo model on the computer. It is not a diagnosis.

Known limitation: in the automated browser run with default values, the camera estimate dropped below the 320/1000 confidence threshold after approximately 1.15 m, and the simulated rover stopped. A complete row pass has not been demonstrated. This may arise from the estimator, synthetic rendering, controller interaction, or modeling assumptions and cannot be used to claim real-world performance.
