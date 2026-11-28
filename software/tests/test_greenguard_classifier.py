import unittest

from software.greenguard_classifier import (
    GreenGuardClassifier,
    crop_for_class,
    make_report,
    normalize_crop,
    supported_crop_counts,
)


LABELS = {
    0: "Corn_(maize)___Cercospora_leaf_spot Gray_leaf_spot",
    1: "Corn_(maize)___Common_rust_",
    2: "Corn_(maize)___Northern_Leaf_Blight",
    3: "Corn_(maize)___healthy",
    4: "Tomato___healthy",
}


class FakeProbs:
    def __init__(self, values):
        self.data = values


class FakeResult:
    def __init__(self, values):
        self.probs = FakeProbs(values)


class FakeModel:
    names = LABELS

    def __init__(self, values):
        self.values = values
        self.calls = 0

    def predict(self, *, source, verbose):
        self.calls += 1
        self.last_source = source
        self.last_verbose = verbose
        return [FakeResult(self.values)]


class CropMappingTests(unittest.TestCase):
    def test_corn_maize_alias_and_disease_separator(self):
        self.assertEqual(crop_for_class(LABELS[0]), "maize")
        self.assertEqual(normalize_crop("Maize (corn)"), "maize")
        self.assertEqual(normalize_crop("Paddy (rice)"), "paddy")

    def test_model_support_counts_only_named_classes(self):
        self.assertEqual(
            supported_crop_counts(LABELS),
            {"maize": 4, "wheat": 0, "paddy": 0},
        )

    def test_sparse_class_map_counts_all_labels(self):
        self.assertEqual(
            supported_crop_counts({2: "Corn_(maize)___healthy", 8: "Wheat___rust"}),
            {"maize": 1, "wheat": 1, "paddy": 0},
        )

    def test_wheat_and_paddy_are_not_misclassified_as_maize(self):
        for crop in ("wheat", "paddy"):
            report = make_report(LABELS, [], crop)
            self.assertEqual(report.status, "unsupported_crop")
            self.assertEqual(report.top_classes, ())


class InferenceSafetyTests(unittest.TestCase):
    def test_unsupported_crop_skips_model_inference(self):
        model = FakeModel([0.1, 0.2, 0.3, 0.2, 0.2])
        report = GreenGuardClassifier(model).predict(object(), "wheat")
        self.assertEqual(report.status, "unsupported_crop")
        self.assertEqual(model.calls, 0)

    def test_maize_winner_requires_human_review(self):
        report = make_report(LABELS, [0.7, 0.1, 0.1, 0.05, 0.05], "maize")
        self.assertEqual(report.status, "review_required")
        self.assertIn("does not control rover movement", report.message)
        self.assertEqual(report.top_classes[0].crop, "maize")

    def test_cross_crop_winner_is_flagged_as_mismatch(self):
        report = make_report(LABELS, [0.1, 0.1, 0.1, 0.1, 0.6], "maize")
        self.assertEqual(report.status, "crop_mismatch")
        self.assertIn("not maize", report.message)

    def test_model_prediction_uses_local_image_without_actuation(self):
        model = FakeModel([0.7, 0.1, 0.1, 0.05, 0.05])
        marker = object()
        result = GreenGuardClassifier(model).predict(marker, "maize")
        self.assertEqual(model.calls, 1)
        self.assertIs(model.last_source, marker)
        self.assertFalse(model.last_verbose)
        self.assertEqual(result.status, "review_required")

    def test_invalid_probability_count_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "scores for"):
            make_report(LABELS, [0.2, 0.8], "maize")

    def test_invalid_top_k_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "positive integer"):
            make_report(LABELS, [0.7, 0.1, 0.1, 0.05, 0.05], "maize", top_k=0)


if __name__ == "__main__":
    unittest.main()
