"""Local SQLite notebook and app-owned photo storage for GreenGuard.

Only normalized JPEG copies live in this store. Imported source paths are never
written to SQLite or included in exports.
"""

from __future__ import annotations

import csv
from contextlib import contextmanager
from datetime import datetime, timezone
import io
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import uuid
import zipfile
from typing import Any, Mapping

try:  # Supports both `python software\vision.py` and package-based unit tests.
    from greenguard_classifier import normalize_crop
except ImportError:  # pragma: no cover - selected by package import layout
    from .greenguard_classifier import normalize_crop


REVIEW_STATES = ("unreviewed", "check_plant", "follow_up", "resolved")
ANALYSIS_STATES = ("pending", "unavailable", "complete", "failed")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")


class StoreValidationError(ValueError):
    """Raised when a field or inspection value is not safe to store."""


def default_data_dir() -> Path:
    """Return the fixed per-user GreenGuard app-data directory."""
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    return base / "GreenGuard" / "FieldNotebook"


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _bounded_text(value: str | None, label: str, max_length: int, *, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise StoreValidationError(f"{label} must be text.")
    value = value.strip()
    if required and not value:
        raise StoreValidationError(f"{label} is required.")
    if len(value) > max_length:
        raise StoreValidationError(f"{label} must be {max_length} characters or fewer.")
    return value


def _optional_finite(value: Any, label: str) -> float | None:
    if value is None or value == "":
        return None
    try:
        result = float(value)
    except (TypeError, ValueError) as exc:
        raise StoreValidationError(f"{label} must be a number.") from exc
    if not math.isfinite(result):
        raise StoreValidationError(f"{label} must be finite.")
    return result


class InspectionStore:
    """SQLite persistence with path-contained, normalized photo storage."""

    def __init__(self, data_dir: str | Path | None = None):
        self.root = Path(data_dir or default_data_dir()).expanduser().resolve()
        self.photos_dir = self.root / "photos"
        self.db_path = self.root / "inspections.sqlite3"
        self.photos_dir.mkdir(parents=True, exist_ok=True)
        self._initialize()

    @contextmanager
    def _connect(self):
        connection = sqlite3.connect(self.db_path, timeout=15)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS fields (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    crop TEXT NOT NULL CHECK (crop IN ('maize','wheat','paddy')),
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS inspections (
                    id TEXT PRIMARY KEY,
                    field_id TEXT NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
                    crop TEXT NOT NULL CHECK (crop IN ('maize','wheat','paddy')),
                    captured_at TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    photo_path TEXT NOT NULL,
                    location_source TEXT,
                    latitude REAL,
                    longitude REAL,
                    location_accuracy_m REAL,
                    row_label TEXT,
                    row_distance_m REAL,
                    note TEXT NOT NULL DEFAULT '',
                    analysis_state TEXT NOT NULL,
                    report_json TEXT NOT NULL,
                    model_sha256 TEXT,
                    analysis_operation_id TEXT NOT NULL,
                    review_state TEXT NOT NULL DEFAULT 'unreviewed',
                    review_note TEXT NOT NULL DEFAULT '',
                    reviewed_at TEXT
                );
                CREATE INDEX IF NOT EXISTS inspections_field_created
                    ON inspections(field_id, created_at DESC);
                """
            )

    def _resolve_owned_path(self, stored_path: str | Path) -> Path:
        candidate = Path(stored_path)
        if not candidate.is_absolute():
            candidate = self.root / candidate
        resolved = candidate.resolve(strict=False)
        root = self.root.resolve(strict=False)
        try:
            resolved.relative_to(root)
        except ValueError as exc:
            raise StoreValidationError("Stored photo path is outside GreenGuard app data.") from exc
        return resolved

    def _remove_owned_file(self, stored_path: str | Path) -> bool:
        try:
            path = self._resolve_owned_path(stored_path)
        except (StoreValidationError, OSError):
            return False
        if path.is_file():
            path.unlink()
            return True
        return False

    @staticmethod
    def _normalize_photo(source: str | Path | Any, destination: Path) -> None:
        """Write an EXIF-free RGB JPEG to destination using Pillow."""
        from PIL import Image, ImageOps

        temporary = destination.with_name(f".{destination.stem}.{uuid.uuid4().hex}.tmp")
        try:
            if isinstance(source, Image.Image):
                normalized = ImageOps.exif_transpose(source).convert("RGB")
                try:
                    normalized.save(temporary, format="JPEG", quality=92, optimize=True)
                finally:
                    normalized.close()
            else:
                with Image.open(source) as opened:
                    opened.seek(0)
                    opened.load()
                    normalized = ImageOps.exif_transpose(opened).convert("RGB")
                    try:
                        normalized.save(temporary, format="JPEG", quality=92, optimize=True)
                    finally:
                        normalized.close()
            os.replace(temporary, destination)
        finally:
            if temporary.exists():
                temporary.unlink()

    @staticmethod
    def _validate_location(
        location_source: str | None,
        latitude: Any,
        longitude: Any,
        location_accuracy_m: Any,
    ) -> tuple[str | None, float | None, float | None, float | None]:
        source = _bounded_text(location_source, "Location source", 80) or None
        lat = _optional_finite(latitude, "Latitude")
        lon = _optional_finite(longitude, "Longitude")
        accuracy = _optional_finite(location_accuracy_m, "Location accuracy")
        if (lat is None) != (lon is None):
            raise StoreValidationError("Latitude and longitude must be provided together.")
        if lat is not None and not -90 <= lat <= 90:
            raise StoreValidationError("Latitude must be between -90 and 90 degrees.")
        if lon is not None and not -180 <= lon <= 180:
            raise StoreValidationError("Longitude must be between -180 and 180 degrees.")
        if accuracy is not None and accuracy < 0:
            raise StoreValidationError("Location accuracy cannot be negative.")
        if lat is None and (source is not None or accuracy is not None):
            raise StoreValidationError("Location source and accuracy require coordinates.")
        if lat is not None and source is None:
            raise StoreValidationError("Add a location source when coordinates are provided.")
        return source, lat, lon, accuracy

    def create_field(self, name: str, crop: str) -> dict[str, Any]:
        field_name = _bounded_text(name, "Field name", 100, required=True)
        try:
            normalized_crop = normalize_crop(crop)
        except ValueError as exc:
            raise StoreValidationError(str(exc)) from exc
        record = {
            "id": uuid.uuid4().hex,
            "name": field_name,
            "crop": normalized_crop,
            "created_at": _utc_now(),
        }
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO fields (id, name, crop, created_at) VALUES (?, ?, ?, ?)",
                (record["id"], record["name"], record["crop"], record["created_at"]),
            )
        return record

    def list_fields(self) -> list[dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT id, name, crop, created_at FROM fields ORDER BY name COLLATE NOCASE, created_at"
            ).fetchall()
        return [dict(row) for row in rows]

    def get_field(self, field_id: str) -> dict[str, Any] | None:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT id, name, crop, created_at FROM fields WHERE id = ?", (field_id,)
            ).fetchone()
        return dict(row) if row else None

    def save_inspection(
        self,
        *,
        field_id: str,
        photo_source: str | Path | Any,
        captured_at: str | None = None,
        location_source: str | None = None,
        latitude: Any = None,
        longitude: Any = None,
        location_accuracy_m: Any = None,
        row_label: str | None = None,
        row_distance_m: Any = None,
        note: str | None = None,
        analysis_state: str = "unavailable",
        report: Mapping[str, Any] | None = None,
        model_sha256: str | None = None,
        operation_id: str | None = None,
    ) -> dict[str, Any]:
        if analysis_state not in ANALYSIS_STATES:
            raise StoreValidationError("Unknown analysis state.")
        location = self._validate_location(location_source, latitude, longitude, location_accuracy_m)
        row_text = _bounded_text(row_label, "Row label", 80) or None
        distance = _optional_finite(row_distance_m, "Row distance")
        if distance is not None and distance < 0:
            raise StoreValidationError("Row distance cannot be negative.")
        note_text = _bounded_text(note, "Note", 4000)
        if model_sha256 is not None and not _SHA256_RE.fullmatch(model_sha256):
            raise StoreValidationError("Model SHA-256 must contain 64 hexadecimal characters.")

        inspection_id = uuid.uuid4().hex
        op_id = operation_id or uuid.uuid4().hex
        relative_photo = Path("photos") / f"{inspection_id}.jpg"
        photo_path = self._resolve_owned_path(relative_photo)
        created = _utc_now()
        try:
            self._normalize_photo(photo_source, photo_path)
            with self._connect() as connection:
                field = connection.execute(
                    "SELECT id, crop FROM fields WHERE id = ?", (field_id,)
                ).fetchone()
                if field is None:
                    raise StoreValidationError("Choose an existing field before saving an inspection.")
                crop_snapshot = str(field["crop"])
                report_value = dict(report or {"status": analysis_state, "message": "Not analyzed."})
                connection.execute(
                    """INSERT INTO inspections (
                        id, field_id, crop, captured_at, created_at, photo_path,
                        location_source, latitude, longitude, location_accuracy_m,
                        row_label, row_distance_m, note, analysis_state, report_json,
                        model_sha256, analysis_operation_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        inspection_id,
                        field_id,
                        crop_snapshot,
                        captured_at or created,
                        created,
                        relative_photo.as_posix(),
                        *location,
                        row_text,
                        distance,
                        note_text,
                        analysis_state,
                        json.dumps(report_value, ensure_ascii=False, sort_keys=True),
                        model_sha256,
                        op_id,
                    ),
                )
        except Exception:
            self._remove_owned_file(relative_photo)
            raise
        return self.get_inspection(inspection_id)  # type: ignore[return-value]

    def get_inspection(self, inspection_id: str) -> dict[str, Any] | None:
        with self._connect() as connection:
            row = connection.execute(
                """SELECT i.*, f.name AS field_name
                   FROM inspections i JOIN fields f ON f.id = i.field_id
                   WHERE i.id = ?""",
                (inspection_id,),
            ).fetchone()
        if row is None:
            return None
        result = dict(row)
        result["report"] = json.loads(result.pop("report_json"))
        return result

    def list_inspections(self, field_id: str) -> list[dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                """SELECT i.*, f.name AS field_name
                   FROM inspections i JOIN fields f ON f.id = i.field_id
                   WHERE i.field_id = ? ORDER BY i.created_at DESC, i.id""",
                (field_id,),
            ).fetchall()
        records = []
        for row in rows:
            item = dict(row)
            item["report"] = json.loads(item.pop("report_json"))
            records.append(item)
        return records

    def photo_path(self, inspection: Mapping[str, Any]) -> Path:
        return self._resolve_owned_path(str(inspection["photo_path"]))

    def begin_analysis(self, inspection_id: str) -> str:
        operation_id = uuid.uuid4().hex
        with self._connect() as connection:
            cursor = connection.execute(
                """UPDATE inspections SET analysis_state = 'pending',
                    report_json = ?, model_sha256 = NULL, analysis_operation_id = ?
                    WHERE id = ?""",
                (
                    json.dumps({"status": "pending", "message": "Local analysis is running."}),
                    operation_id,
                    inspection_id,
                ),
            )
            if cursor.rowcount != 1:
                raise StoreValidationError("This inspection no longer exists.")
        return operation_id

    def update_analysis(
        self,
        inspection_id: str,
        operation_id: str,
        *,
        state: str,
        report: Mapping[str, Any],
        model_sha256: str | None,
    ) -> bool:
        if state not in ANALYSIS_STATES:
            raise StoreValidationError("Unknown analysis state.")
        if model_sha256 is not None and not _SHA256_RE.fullmatch(model_sha256):
            raise StoreValidationError("Model SHA-256 must contain 64 hexadecimal characters.")
        payload = json.dumps(dict(report), ensure_ascii=False, sort_keys=True)
        with self._connect() as connection:
            cursor = connection.execute(
                """UPDATE inspections SET analysis_state = ?, report_json = ?, model_sha256 = ?
                   WHERE id = ? AND analysis_operation_id = ?""",
                (state, payload, model_sha256, inspection_id, operation_id),
            )
            return cursor.rowcount == 1

    def update_review(self, inspection_id: str, state: str, note: str | None = None) -> dict[str, Any]:
        if state not in REVIEW_STATES:
            raise StoreValidationError("Choose unreviewed, check plant, follow-up, or resolved.")
        review_note = _bounded_text(note, "Farmer review note", 2000)
        reviewed_at = None if state == "unreviewed" else _utc_now()
        with self._connect() as connection:
            cursor = connection.execute(
                """UPDATE inspections SET review_state = ?, review_note = ?, reviewed_at = ?
                   WHERE id = ?""",
                (state, review_note, reviewed_at, inspection_id),
            )
            if cursor.rowcount != 1:
                raise StoreValidationError("This inspection no longer exists.")
        return self.get_inspection(inspection_id)  # type: ignore[return-value]

    def delete_inspection(self, inspection_id: str) -> bool:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT photo_path FROM inspections WHERE id = ?", (inspection_id,)
            ).fetchone()
            if row is None:
                return False
            stored_photo = str(row["photo_path"])
            connection.execute("DELETE FROM inspections WHERE id = ?", (inspection_id,))
        # Do not follow an unsafe database path outside the app-data root.
        self._remove_owned_file(stored_photo)
        return True

    def export_field(self, field_id: str, destination: str | Path) -> Path:
        field = self.get_field(field_id)
        if field is None:
            raise StoreValidationError("Choose an existing field to export.")
        records = self.list_inspections(field_id)
        dest = Path(destination).expanduser().resolve()
        try:
            dest.relative_to(self.root.resolve())
        except ValueError:
            pass
        else:
            raise StoreValidationError("Choose an export location outside GreenGuard app data.")
        if not dest.parent.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
        temp_path = dest.with_name(f".{dest.stem}.{uuid.uuid4().hex}.tmp")
        try:
            with zipfile.ZipFile(temp_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.writestr(
                    "field.json",
                    json.dumps(field, ensure_ascii=False, indent=2, sort_keys=True),
                )
                json_records: list[dict[str, Any]] = []
                csv_buffer = io.StringIO(newline="")
                writer = csv.DictWriter(
                    csv_buffer,
                    fieldnames=(
                        "id", "field_id", "field_name", "crop", "captured_at", "created_at",
                        "photo", "location_source", "latitude", "longitude", "location_accuracy_m",
                        "row_label", "row_distance_m", "note", "analysis_state", "report_json",
                        "model_sha256", "review_state", "review_note", "reviewed_at",
                    ),
                )
                writer.writeheader()
                for record in records:
                    photo_name = f"photos/{record['id']}.jpg"
                    path = self.photo_path(record)
                    if not path.is_file():
                        raise FileNotFoundError(f"Stored photo is missing for inspection {record['id']}.")
                    archive.write(path, photo_name)
                    exported = {
                        key: value
                        for key, value in record.items()
                        if key not in {"photo_path", "analysis_operation_id", "report"}
                    }
                    exported["photo"] = photo_name
                    exported["report"] = record["report"]
                    json_records.append(exported)
                    row = {key: record.get(key) for key in writer.fieldnames}
                    row["photo"] = photo_name
                    row["report_json"] = json.dumps(record["report"], ensure_ascii=False, sort_keys=True)
                    writer.writerow(row)
                archive.writestr("inspections.csv", csv_buffer.getvalue().encode("utf-8-sig"))
                archive.writestr(
                    "inspections.json",
                    json.dumps(json_records, ensure_ascii=False, indent=2, sort_keys=True),
                )
                archive.writestr(
                    "README.txt",
                    "GreenGuard local desktop photo-review export.\n"
                    "Contains farmer-entered records, model suggestions, review states, and normalized photos.\n"
                    "It does not contain a rover connection or confirm plant health.\n",
                )
            os.replace(temp_path, dest)
        finally:
            if temp_path.exists():
                temp_path.unlink()
        return dest
