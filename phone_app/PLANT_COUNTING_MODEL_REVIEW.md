# GreenGuard plant-count model review

## Decision

The supplied `best.pt` cannot count individual plants. Keep it for the selected-crop photo-classification feature. The most promising open-source starting point found is [TasselNetV4](https://github.com/tiny-smart/TasselNetV4), a plant-agnostic few-shot counting research model. It is not ready to drop into GreenGuard's phone app.

## What `best.pt` does

- The source checkpoint hash matches `C:\Users\manan\OneDrive\Desktop\GreenGuard_AI\best.pt` and the source hash recorded in `models/metadata.json`.
- It is a 38-class whole-image classifier for 14 crops. It returns one class score vector for a photo. Its output contains no boxes, masks, centers, or separate instance scores.
- `plant-model.mjs` already uses the farmer's selected crop to limit eligible classes. It now also withholds plant details when the model's highest-scoring class belongs to another crop. This is a conservative display filter, not proof that the crop was identified correctly and not a plant counter.
- The farmer-facing phone camera/gallery is the image source for this model. The Waveshare camera sends path guidance to the NodeMCU; it does not stream image frames to the phone.

## Open-source counter candidate

The strongest general-purpose open-source starting point found is [TasselNetV4](https://github.com/tiny-smart/TasselNetV4), whose authors describe plant-agnostic counting across plant species. The official repository reports PAC-105 mean absolute count error of 16.04 in its three-shot setting and 18.04 in its one-shot setting; PAC-Somalia results are 8.88 and 10.98 respectively. Those benchmark results do not establish accuracy on GreenGuard farm rows or a phone camera.

The repository publishes Apache-2.0 code and a 1.05 GB checkpoint. Its pinned environment includes CUDA, PyTorch and `flash-attn`; its documented inference path evaluates datasets and reports aggregate count metrics. The source validation path takes exemplar boxes and scale information and sums density-map outputs for image counts. It does not provide a browser/Android build or a GreenGuard-ready ONNX model. See the [official evaluation script](https://raw.githubusercontent.com/tiny-smart/TasselNetV4/main/val_local.py) and [environment file](https://raw.githubusercontent.com/tiny-smart/TasselNetV4/main/environment.yaml).

### Fit to GreenGuard

TasselNetV4 is a research starting point, not a drop-in Android counter. The most natural GreenGuard interaction would be: farmer selects the crop, then taps a few example plant centres in an initial phone-camera frame for the model's few-shot reference input. The crop choice can prevent results from being saved under the wrong field; the tapped examples tell a class-agnostic counter what visual object to count. This is different from loading a separately trained counting model for each crop.

The requested stop-after-N-plants behavior also needs counts to represent unique plants across moving video. TasselNetV4's public validation code sums image density outputs; it does not provide persistent plant identities across overlapping frames. GreenGuard would still need a phone-side video pipeline, overlap/deduplication or a calibrated counting line, and a rule to count on the outbound pass only so the reverse pass does not double the total. The rover has no wheel encoders, so distance-based image spacing would be approximate.

### Alternatives checked

- [OpenPheno](https://github.com/openpheno/OpenPheno) is a smartphone phenotyping project, but its documented count tools cover seeds, tomato fruit and corn kernels. It runs through a WeChat mini-program and requires internet/cloud processing. It does not provide the offline, whole-plant row counter GreenGuard needs.
- The sample [CountIt Android app](https://github.com/ailoadtech/countit_app) uses an EfficientDet-Lite2 COCO model with a broad “potted plant” label. Its repository describes the app as educational; it does not supply crop-specific plant-instance detections for moving row footage.
- [Plant_Counting](https://github.com/LittleCoinCoin/Plant_Counting) uses spatial row geometry and a multi-agent system on UAV field images. Its authors say the package is under development and describe an aerial-image pipeline; it is not a ready phone-video counter for GreenGuard's side-facing camera.
- The [LUMS UAV phenotyping project](https://github.com/LUMS-WIT/infrastructure-free-uav-phenotyping) includes an approximately 80 MB RiceNet counting checkpoint trained for rice imagery. Its reported pipeline uses high-resolution overhead UAV orthomosaics and tiles, so it is crop-specific and its published results do not transfer to GreenGuard's side-view phone video.

**Recommendation:** keep TasselNetV4 as the open-source candidate for a later phone-counter implementation. Do not show an automatic plant count yet. To turn it into a GreenGuard feature, first port or replace its runtime for Android, then collect representative row video with counted plants and assess duplicate/missed counts on the OPPO F31 5G.

## Phone counting workflow still needed

The phone app already stores the selected field crop and has a rear-camera/gallery path. A count workflow would use that selection as the target, process row-view frames, and show only results for the selected crop. Because the rover crosses a row forward and backward, the counter must count on one pass only or deduplicate plants seen on the return pass. The current firmware exposes pass state over Bluetooth, which can support that gate.

Before calling any model a usable counter, GreenGuard needs a phone-compatible model artifact/runtime and a count check on the target phone. It also needs representative GreenGuard row footage and count labels to measure errors from the actual camera angle, crop spacing, growth stage, lighting, overlap, and rover speed. The app must not show an automatic plant number from `best.pt`.

## Sources

- [Official TasselNetV4 repository](https://github.com/tiny-smart/TasselNetV4) — task, benchmark results, checkpoint size, dependencies, code license.
- [Official TasselNetV4 test entry point](https://github.com/tiny-smart/TasselNetV4/blob/main/test_checkpoint.py) — inference setup and aggregate count evaluation.
- [TasselNetV4 validation code](https://raw.githubusercontent.com/tiny-smart/TasselNetV4/main/val_local.py) — exemplar inputs and per-image density-map summation.
- [OpenPheno repository](https://github.com/openpheno/OpenPheno) — documented phone platform, supported counting tools and internet requirement.
- [CountIt Android app](https://github.com/ailoadtech/countit_app) — example COCO/TFLite detector and its stated educational scope.
- [Plant_Counting repository](https://github.com/LittleCoinCoin/Plant_Counting) — UAV imagery and spatial-geometry counting method.
- [LUMS UAV phenotyping repository](https://github.com/LUMS-WIT/infrastructure-free-uav-phenotyping) — rice-specific UAV counting model and input pipeline.
- [GreenGuard model metadata](models/metadata.json) — source checkpoint hash, task, class count, crop count, and current limitations.
