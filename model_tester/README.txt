# GreenGuard best.pt tester for Windows

This is a separate desktop tester for a local Ultralytics classification checkpoint. It requires Python on your laptop, the original best.pt, and a leaf photo. The checkpoint is not included.

1. Place best.pt in this folder, or select it later with Browse.
2. Open this folder, type cmd in the address bar, and press Enter.
3. Run:
   py -m pip install ultralytics pillow
4. Run:
   py model_tester.py
5. Select the .pt checkpoint and a photo, then click ANALYZE PHOTO.

The first dependency installation can be large. Model inference runs on CPU and may take time. The model file is executed by PyTorch when loaded; only open checkpoints you trust. If you encounter errors, send the full error text.
The expected GreenGuard reference checkpoint SHA-256 is d82f3f1b6671e6f1256f51b74635446c7211fade4789cb63277b9ef6611894b8. A different file can be tested but is flagged in the UI. Predictions are whole-image classifications, not diagnoses or counts. This source has been syntax and mock tested; actual inference has not been tested on your laptop.
