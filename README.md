# GreenGuard — Work-in-progress integration

**Not ready to drive.** See firmware/greenguard_current/README.md for current limitations. The phone model and device links are not verified on target hardware.

Private working snapshot prepared 2026-11-28 for the current GreenGuard hardware configuration.

## What's here

- `firmware/greenguard_current/` — paired ESP32 and Waveshare ESP32-S3 sketches, their shared guidance message header, and the wiring/upload guide.
- `phone_app/` — the farmer-facing web app, its source tests, and the derived ONNX classifier used for whole-photo crop filtering/classification.
- `software/` — a separate Windows desktop field-photo notebook and its tests.

The raw `best.pt` checkpoint is not included. The ONNX file in `phone_app/models/` is derived from that user-provided checkpoint. Its training-data and redistribution terms still need review, so keep this repository private and do not publish it until those terms are resolved.

## Quick pointers

- Start with `firmware/greenguard_current/README.md` for the board pin maps, wiring, and flashing steps.
- Start with `phone_app/README.md` for the phone app setup and limits.
- Start with `software/README.md` for the independent desktop notebook.

## Important limits

This is a source snapshot, not proof that the rover is fully integrated or safe to drive. The firmware documentation records unverified electrical ratings and commissioning checks. In particular, do not power the selected 12 V motors directly from a fully charged 3S pack (12.6 V) unless the voltage is limited or the motor supplier confirms that voltage is allowed. Follow the current wiring guide and complete the physical checks before driving.

The phone classifier is a whole-photo suggestion tool; it does not locate/count individual plants or diagnose disease. The path camera and steering software are separate from the phone classifier. GPS is coarse location only, and hardware/field performance has not been established by this source package.

No CAD, Gerbers, historical DRV8833/XIAO firmware, raw video datasets, user field records, virtual environments, Python caches, or raw model checkpoint are included.
