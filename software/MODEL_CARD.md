# GreenGuard crop-photo classifier: model card

## Intended role

The checkpoint is an optional local image-classification component in GreenGuard's **desktop manual photo-review notebook**. It can add a ranked whole-image class suggestion to a saved photo record. It does not decide what the farmer should do, direct a rover, identify a lesion location, or provide a treatment recommendation.

## Checkpoint metadata observed

The user-provided `best.pt` was inspected statically; it was not executed or copied into this repository.

| Property | Available metadata |
|---|---|
| Task | Image classification |
| Model family | YOLOv8n-cls |
| Ultralytics metadata version | 8.4.60 |
| Number of labels | 38 |
| Training-data identifier | `YOLO_Dataset`; dataset/source provenance was not present in the checkpoint metadata |
| Crop coverage | Four Corn (maize) classes; no wheat or paddy/rice class |
| Checkpoint license metadata | AGPL-3.0 |
| GreenGuard field-image validation | Not supplied or verified |

## How the application treats outputs

The application saves the photo and farmer-entered field notes before attempting inference. If weights are missing or inference fails, the manual inspection remains available. If the selected crop has no matching model class, the record is saved and no prediction is run. For the supplied checkpoint, wheat and paddy records therefore remain manual.

A model score is not calibrated field evidence. A high score is not a diagnosis, severity measure, disease-free assurance, or a reason to choose a treatment. The farmer's review state is stored separately from the model report. `Resolved by farmer` means the farmer marked the record resolved; it does not mean the model verified plant health.

## Known limits and risks

- The model classifies the entire image and does not return lesion boxes or affected-area measurements.
- Field capture conditions, crop stage, camera distance, lighting, and local disease variation have not been evaluated for this checkpoint.
- No independent evaluation set, confusion matrix, calibration study, or field trial was supplied for review.
- Only the named maize classes are in scope for this checkpoint. The app does not relabel wheat or paddy as maize.
- The app does not connect to a phone, acquire GPS, communicate with the rover, or control motors.

## Data handling

The checkpoint is an external file supplied by the user and stays outside the repository. Inference is local. The app stores the model file's SHA-256 on an analyzed record, along with its report, so the file used can be identified later. Imported photos are normalized to app-owned RGB JPEG copies with EXIF removed. The original absolute photo path is not saved. Field exports are created only when the user requests them and include normalized photo copies.

## License and provenance cautions

The checkpoint metadata says AGPL-3.0. That metadata is not a legal determination or proof that the checkpoint and training set may be redistributed. The training-data provenance and rights are unresolved. Confirm the applicable model, dependency, training-data, and intended-distribution obligations before publishing or bundling the checkpoint. Do not treat the project's software license draft as automatically relicensing this model.

Only load a checkpoint from a trusted source. The current integration uses the normal local Ultralytics/PyTorch loading path and does not sandbox `.pt` deserialization.
