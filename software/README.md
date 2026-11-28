# GreenGuard desktop field notebook

This software slice is an **offline desktop photo notebook** for maize, wheat, and paddy fields. It helps a farmer keep field observations together, see an optional local model suggestion, and record what the farmer decided to check. The active implementation is manual photo review on a Windows computer. It does not connect to a rover, command motors, capture from a phone, acquire GPS, detect crop rows, or run autonomously. The separate `phone_app/` PWA has a synthetic v3 stationary-capture walkthrough inside its closed-by-default Developer tools area; it has no live rover transport or physical-settling evidence and does not change this desktop app.

## How a farmer uses it

1. Create or choose a named field and crop.
2. Import a crop photo from the computer, add a note, and optionally enter a row label, distance, or hand-entered coordinates.
3. Save the inspection. GreenGuard keeps an app-owned RGB JPEG copy with EXIF removed. The original photo's path is not stored.
4. If a compatible local checkpoint is ready, GreenGuard adds its whole-image class scores as a **model suggestion**. The farmer can view the saved photo and record `Unreviewed`, `Check plant`, `Follow-up`, or `Resolved by farmer`.
5. Export one chosen field only when requested. The ZIP contains that field's CSV and JSON records and normalized photos. Nothing is uploaded or shared automatically.

The app keeps data in the per-user `GreenGuard/FieldNotebook` app-data directory (`%LOCALAPPDATA%` on Windows). Use **Export this field…** to make a separate local archive. Deleting a record asks for confirmation and removes only that record and its app-owned photo copy.

## Install and run on Windows

The notebook needs Python 3.10+, Tkinter, and Pillow. SQLite, CSV, JSON, and ZIP support come with Python. For manual photo records without model inference:

```powershell
py -3.10 -m venv .venv-greenguard
.\.venv-greenguard\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r software\requirements.txt
python software\vision.py
```

To enable the optional local YOLO checkpoint, install the separate vision dependencies. For CPU inference, install the matching CPU PyTorch packages first:

```powershell
python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r software\requirements-vision.txt
python software\vision.py --weights "C:\path\to\your\checkpoint.pt"
```

The checkpoint path is optional and is never hard-coded. Supply it with `--weights` or set `GREENGUARD_MODEL_PATH` in your local environment; without either, the notebook still supports manual records and shows that model suggestions are unavailable. `--data-dir` can be used for a test or alternate local app-data folder; ordinary use should keep the default.

If weights are absent or fail to load, the notebook still saves and browses manual photo records. With the supplied checkpoint, maize has four named classes; wheat and paddy have none, so their records remain manual. A future checkpoint can be used for a crop only when its class names actually include that crop.

## Boundaries

- **Photo record:** imported image, crop selected for the field, farmer note, and optional hand-entered row/location details.
- **Model suggestion:** whole-image class labels and scores from the selected local checkpoint. Scores are not calibrated field evidence or a diagnosis. This classifier does not mark lesion locations, quantify severity, confirm disease-free plants, recommend treatment, or control rover movement.
- **Farmer review:** the human-selected review state. `Resolved by farmer` records the farmer's decision and does not mean the model confirmed plant health.
- **Desktop-app boundary:** phone capture, GPS acquisition, rover connectivity, row vision, alerts, and autonomous operation are not implemented by this desktop app. The PWA's optional developer walkthrough uses synthetic rover status; manual notebook photos do not require rover status. Live transport/authentication and device integration remain absent.

No map or network service is required. Location fields are optional and only accept values entered by the user; this app does not obtain device location. App records and photo copies stay on this computer until the user explicitly exports them.

## Model and rights notes

See [`MODEL_CARD.md`](MODEL_CARD.md) before loading or distributing a checkpoint. The user-provided `best.pt` metadata identifies AGPL-3.0; training-data provenance and rights are unresolved. The checkpoint remains external to this repository. Do not copy it into a public source release or describe it as MIT-licensed without confirming the applicable rights and obligations.

## Checks

Run the software unit tests without needing the checkpoint:

```powershell
python -m unittest discover -s software\tests -v
```

The tests cover crop/model truth boundaries, local persistence, photo normalization, validation, operation attribution, deletion containment, and field export. They do not establish farmer usability, plant-disease accuracy, field performance, or physical rover integration.
