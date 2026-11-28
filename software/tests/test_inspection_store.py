import csv
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from PIL import Image

from software.greenguard_classifier import make_report
from software.inspection_store import InspectionStore, StoreValidationError
from software.inspection_workflow import InspectionWorkflow


LABELS = {
    0: "Corn_(maize)___Cercospora_leaf_spot Gray_leaf_spot",
    1: "Corn_(maize)___Common_rust_",
    2: "Corn_(maize)___Northern_Leaf_Blight",
    3: "Corn_(maize)___healthy",
}


class UnsupportedClassifier:
    crop_counts = {"maize": 4, "wheat": 0, "paddy": 0}

    def __init__(self):
        self.calls = 0

    def predict(self, image, crop):
        self.calls += 1
        raise AssertionError("unsupported crops must not run inference")


class FailingClassifier:
    crop_counts = {"maize": 4, "wheat": 0, "paddy": 0}

    def predict(self, image, crop):
        raise RuntimeError("synthetic inference failure")


class WorkingClassifier:
    crop_counts = {"maize": 4, "wheat": 0, "paddy": 0}

    def predict(self, image, crop):
        return make_report(LABELS, [0.6, 0.2, 0.1, 0.1], crop)


class InspectionStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.store = InspectionStore(self.root / "app-data")
        self.source_dir = self.root / "camera export"
        self.source_dir.mkdir()
        self.source_photo = self.source_dir / "Original Leaf Photo.jpg"
        image = Image.new("RGB", (40, 24), (34, 128, 71))
        exif = Image.Exif()
        exif[271] = "Camera vendor"
        exif[315] = "source-path-marker"
        exif[274] = 6
        image.save(self.source_photo, format="JPEG", exif=exif)
        image.close()
        self.maize = self.store.create_field("North field", "maize")

    def tearDown(self):
        self.temp.cleanup()

    def save(self, field=None, **kwargs):
        return self.store.save_inspection(
            field_id=(field or self.maize)["id"],
            photo_source=self.source_photo,
            **kwargs,
        )

    def test_fields_and_inspections_persist_after_store_reopens(self):
        record = self.save(note="Check the lower leaves by eye.", row_label="A3")
        reopened = InspectionStore(self.root / "app-data")
        self.assertEqual(reopened.list_fields(), [self.maize])
        saved = reopened.get_inspection(record["id"])
        self.assertEqual(saved["field_id"], self.maize["id"])
        self.assertEqual(saved["crop"], "maize")
        self.assertEqual(saved["note"], "Check the lower leaves by eye.")
        self.assertEqual(saved["row_label"], "A3")
        self.assertTrue(saved["photo_path"].startswith("photos/"))
        self.assertNotIn(str(self.source_photo), saved["photo_path"])

    def test_photo_is_normalized_to_rgb_jpeg_without_exif(self):
        record = self.save()
        photo_path = self.store.photo_path(record)
        with Image.open(photo_path) as normalized:
            self.assertEqual(normalized.format, "JPEG")
            self.assertEqual(normalized.mode, "RGB")
            self.assertEqual(dict(normalized.getexif()), {})
        self.assertEqual(Path(record["photo_path"]).name, f"{record['id']}.jpg")

    def test_unsupported_crop_saves_manual_record_without_inference(self):
        wheat = self.store.create_field("Wheat trial", "wheat")
        classifier = UnsupportedClassifier()
        record = InspectionWorkflow(self.store).save_inspection(
            field_id=wheat["id"],
            photo_source=self.source_photo,
            classifier=classifier,
            note="Manual wheat observation",
        )
        self.assertEqual(classifier.calls, 0)
        self.assertEqual(record["analysis_state"], "unavailable")
        self.assertEqual(record["report"]["status"], "unsupported_crop")
        self.assertTrue(self.store.photo_path(record).is_file())

    def test_missing_weights_does_not_prevent_manual_record_save(self):
        record = InspectionWorkflow(self.store).save_inspection(
            field_id=self.maize["id"], photo_source=self.source_photo, classifier=None
        )
        self.assertEqual(record["analysis_state"], "unavailable")
        self.assertEqual(record["report"]["status"], "unavailable")
        self.assertTrue(self.store.photo_path(record).is_file())

    def test_inference_failure_keeps_record_and_photo(self):
        notifications = []
        workflow = InspectionWorkflow(self.store)
        record = workflow.save_inspection(
            field_id=self.maize["id"], photo_source=self.source_photo, classifier=FailingClassifier(),
            on_saved=lambda saved: notifications.append(
                self.store.get_inspection(saved["id"])["analysis_state"]
            ),
        )
        self.assertEqual(notifications, ["pending"])
        self.assertEqual(record["analysis_state"], "failed")
        self.assertIn("did not complete", record["report"]["message"])
        self.assertTrue(self.store.photo_path(record).is_file())

    def test_validates_coordinates_and_distances(self):
        valid = self.save(
            latitude="23.0225",
            longitude="72.5714",
            location_accuracy_m="4.5",
            location_source="Manual entry",
            row_distance_m="12.75",
        )
        self.assertEqual(valid["latitude"], 23.0225)
        self.assertEqual(valid["row_distance_m"], 12.75)
        invalid = (
            {"latitude": 91, "longitude": 0, "location_source": "Manual entry"},
            {"latitude": 1, "location_source": "Manual entry"},
            {"latitude": 1, "longitude": 2},
            {"latitude": float("nan"), "longitude": 0, "location_source": "Manual entry"},
            {"row_distance_m": -0.1},
            {"location_accuracy_m": -1},
        )
        for values in invalid:
            with self.subTest(values=values):
                with self.assertRaises(StoreValidationError):
                    self.save(**values)

    def test_stale_operation_cannot_overwrite_current_result_or_another_record(self):
        workflow = InspectionWorkflow(self.store)
        first = self.save(analysis_state="pending", report={"status": "pending"})
        second = self.save(analysis_state="unavailable", report={"status": "unavailable"})
        stale_snapshot = workflow.snapshot_for_record(first, new_operation=True)
        current_snapshot = workflow.snapshot_for_record(first, new_operation=True)

        self.assertFalse(workflow.run_snapshot(stale_snapshot, WorkingClassifier(), model_sha256="a" * 64))
        self.assertTrue(workflow.run_snapshot(current_snapshot, WorkingClassifier(), model_sha256="b" * 64))
        updated_first = self.store.get_inspection(first["id"])
        untouched_second = self.store.get_inspection(second["id"])
        self.assertEqual(updated_first["analysis_state"], "complete")
        self.assertEqual(updated_first["model_sha256"], "b" * 64)
        self.assertEqual(untouched_second["analysis_state"], "unavailable")
        self.assertEqual(untouched_second["report"]["status"], "unavailable")

    def test_failed_database_save_removes_only_new_normalized_photo(self):
        with self.assertRaises(StoreValidationError):
            self.store.save_inspection(field_id="missing-field", photo_source=self.source_photo)
        self.assertEqual(list(self.store.photos_dir.glob("*.jpg")), [])
        self.assertTrue(self.source_photo.is_file())

    def test_farmer_review_is_separate_and_records_review_time(self):
        record = self.save()
        self.assertEqual(record["review_state"], "unreviewed")
        self.assertIsNone(record["reviewed_at"])
        follow_up = self.store.update_review(record["id"], "follow_up", "Look again tomorrow.")
        self.assertEqual(follow_up["review_state"], "follow_up")
        self.assertEqual(follow_up["review_note"], "Look again tomorrow.")
        self.assertIsNotNone(follow_up["reviewed_at"])
        resolved = self.store.update_review(record["id"], "resolved", "Farmer checked this plant.")
        self.assertEqual(resolved["review_state"], "resolved")
        self.assertEqual(resolved["analysis_state"], "unavailable")

    def test_export_refuses_to_overwrite_app_data(self):
        self.save()
        with self.assertRaises(StoreValidationError):
            self.store.export_field(self.maize["id"], self.store.db_path)
        self.assertTrue(self.store.db_path.is_file())

    def test_export_contains_only_selected_field_records_and_opaque_photo_names(self):
        first = self.save(note="North row")
        south = self.store.create_field("South field", "paddy")
        other = self.save(field=south, note="South row")
        export_path = self.root / "north-export.zip"
        self.store.export_field(self.maize["id"], export_path)

        with zipfile.ZipFile(export_path) as archive:
            names = set(archive.namelist())
            self.assertEqual(names, {
                "field.json", "inspections.csv", "inspections.json", "README.txt",
                f"photos/{first['id']}.jpg",
            })
            field = json.loads(archive.read("field.json"))
            records = json.loads(archive.read("inspections.json"))
            rows = list(csv.DictReader(archive.read("inspections.csv").decode("utf-8-sig").splitlines()))
            text_payload = "\n".join(
                archive.read(name).decode("utf-8", errors="ignore")
                for name in names if name.endswith((".json", ".csv", ".txt"))
            )
        self.assertEqual(field["id"], self.maize["id"])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["id"], first["id"])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["photo"], f"photos/{first['id']}.jpg")
        self.assertNotIn(other["id"], text_payload)
        self.assertNotIn(str(self.source_photo), text_payload)
        self.assertNotIn(str(self.root), text_payload)
        self.assertRegex(records[0]["photo"], r"^photos/[0-9a-f]{32}\.jpg$")

    def test_delete_is_single_record_and_never_follows_external_photo_path(self):
        first = self.save()
        second = self.save(note="Keep this record")
        first_photo = self.store.photo_path(first)
        second_photo = self.store.photo_path(second)
        outside = self.root / "outside.jpg"
        outside.write_bytes(b"do not delete")
        with self.store._connect() as connection:
            connection.execute(
                "UPDATE inspections SET photo_path = ? WHERE id = ?", (str(outside), first["id"])
            )

        self.assertTrue(self.store.delete_inspection(first["id"]))
        self.assertIsNone(self.store.get_inspection(first["id"]))
        self.assertTrue(self.store.get_inspection(second["id"]))
        self.assertTrue(second_photo.is_file())
        self.assertTrue(outside.is_file())
        self.assertTrue(first_photo.is_file())  # Unsafe path metadata must not delete a sibling photo.
        with self.assertRaises(StoreValidationError):
            self.store._resolve_owned_path(outside)
        self.assertTrue(self.store.delete_inspection(second["id"]))
        self.assertFalse(second_photo.exists())
        self.assertTrue(outside.exists())
        self.assertTrue(first_photo.exists())


if __name__ == "__main__":
    unittest.main()
