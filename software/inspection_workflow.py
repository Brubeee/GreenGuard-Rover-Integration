"""Small orchestration layer for saved-photo analysis and result attribution."""

from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
from pathlib import Path
from typing import Any, Callable

try:  # Supports direct script launch and package-based unit tests.
    from inspection_store import InspectionStore
except ImportError:  # pragma: no cover - selected by package import layout
    from .inspection_store import InspectionStore


@dataclass(frozen=True)
class AnalysisSnapshot:
    """Immutable identity and crop/photo snapshot for one background task."""

    inspection_id: str
    field_id: str
    crop: str
    operation_id: str
    photo_path: Path


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def report_to_dict(report: Any) -> dict[str, Any]:
    return {
        "selected_crop": report.selected_crop,
        "status": report.status,
        "model_class_count": report.model_class_count,
        "selected_crop_class_count": report.selected_crop_class_count,
        "message": report.message,
        "top_classes": [asdict(item) for item in report.top_classes],
    }


class InspectionWorkflow:
    def __init__(self, store: InspectionStore):
        self.store = store

    def snapshot_for_record(self, record: dict[str, Any], *, new_operation: bool = False) -> AnalysisSnapshot:
        operation_id = (
            self.store.begin_analysis(record["id"])
            if new_operation
            else record["analysis_operation_id"]
        )
        current = self.store.get_inspection(record["id"])
        if current is None:
            raise ValueError("This inspection no longer exists.")
        return AnalysisSnapshot(
            inspection_id=current["id"],
            field_id=current["field_id"],
            crop=current["crop"],
            operation_id=operation_id,
            photo_path=self.store.photo_path(current),
        )

    def save_inspection(
        self,
        *,
        field_id: str,
        photo_source: str | Path | Any,
        classifier: Any | None,
        model_sha256: str | None = None,
        on_saved: Callable[[dict[str, Any]], None] | None = None,
        **details: Any,
    ) -> dict[str, Any]:
        """Persist first, then attempt optional local inference without risking the record."""
        field = self.store.get_field(field_id)
        if field is None:
            raise ValueError("Choose an existing field before saving an inspection.")

        crop = field["crop"]
        supports_crop = bool(classifier and classifier.crop_counts.get(crop, 0) > 0)
        should_run = supports_crop
        if should_run:
            starting_state = "pending"
            starting_report = {"status": "pending", "message": "Local analysis is running."}
        elif classifier is None:
            starting_state = "unavailable"
            starting_report = {
                "status": "unavailable",
                "message": "No local model is available. The manual inspection was saved.",
            }
        else:
            starting_state = "unavailable"
            starting_report = {
                "status": "unsupported_crop",
                "message": (
                    f"This checkpoint has no {crop} classes. No prediction was run; "
                    "the manual inspection was saved."
                ),
                "selected_crop": crop,
                "top_classes": [],
            }
        record = self.store.save_inspection(
            field_id=field_id,
            photo_source=photo_source,
            analysis_state=starting_state,
            report=starting_report,
            model_sha256=None,
            **details,
        )
        if on_saved is not None:
            try:
                on_saved(record)
            except Exception:
                # A UI notification is best effort; the database commit is authoritative.
                pass

        if should_run:
            snapshot = self.snapshot_for_record(record)
            try:
                self.run_snapshot(snapshot, classifier, model_sha256=model_sha256)
            except Exception:
                # A failure while recording the optional result must not undo or
                # misreport the already committed manual inspection.
                pass
            record = self.store.get_inspection(record["id"]) or record
        return record

    def run_snapshot(
        self,
        snapshot: AnalysisSnapshot,
        classifier: Any,
        *,
        model_sha256: str | None = None,
    ) -> bool:
        """Analyze the snapshot photo and apply only to its matching operation id."""
        try:
            if snapshot.crop not in classifier.crop_counts or classifier.crop_counts[snapshot.crop] == 0:
                result = {
                    "selected_crop": snapshot.crop,
                    "status": "unsupported_crop",
                    "top_classes": [],
                    "message": (
                        f"This checkpoint has no {snapshot.crop} classes. No prediction was run. "
                        "The saved photo remains available for human review."
                    ),
                }
                state = "unavailable"
            else:
                from PIL import Image

                with Image.open(snapshot.photo_path) as opened:
                    image = opened.convert("RGB")
                try:
                    prediction = classifier.predict(image, snapshot.crop)
                finally:
                    image.close()
                result = report_to_dict(prediction)
                state = "unavailable" if prediction.status == "unsupported_crop" else "complete"
        except Exception as exc:
            result = {
                "selected_crop": snapshot.crop,
                "status": "failed",
                "top_classes": [],
                "message": "Local analysis did not complete. The manual inspection was saved.",
                "error_type": type(exc).__name__,
            }
            state = "failed"
        return self.store.update_analysis(
            snapshot.inspection_id,
            snapshot.operation_id,
            state=state,
            report=result,
            model_sha256=model_sha256,
        )
