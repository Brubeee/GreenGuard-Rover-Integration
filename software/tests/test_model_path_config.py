import unittest
from pathlib import Path

from software.vision import resolve_model_path


class ModelPathConfigTests(unittest.TestCase):
    def test_manual_mode_has_no_implicit_checkpoint(self):
        self.assertIsNone(resolve_model_path(None, None))
        self.assertIsNone(resolve_model_path(None, "   "))

    def test_environment_path_is_optional_fallback(self):
        self.assertEqual(
            resolve_model_path(None, r"D:\models\greenguard.pt"),
            Path(r"D:\models\greenguard.pt"),
        )

    def test_cli_path_takes_precedence_over_environment(self):
        cli_path = Path("local-model.pt")
        self.assertEqual(
            resolve_model_path(cli_path, r"D:\models\other.pt"),
            cli_path,
        )


if __name__ == "__main__":
    unittest.main()
