"""Local, human-review-only classifier adapter for GreenGuard leaf photos."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any, Mapping, Sequence


CROP_CHOICES = ("maize", "wheat", "paddy")
_CROP_ALIASES = {
    "maize": {"maize", "corn", "cornmaize", "maizecorn"},
    "wheat": {"wheat"},
    "paddy": {"paddy", "rice", "paddyrice", "riceseedling"},
}


def _token(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", value.casefold())


def normalize_crop(value: str) -> str:
    """Convert the UI crop label to one of maize, wheat, or paddy."""
    token = _token(value)
    for crop, aliases in _CROP_ALIASES.items():
        if token in {_token(alias) for alias in aliases}:
            return crop
    raise ValueError(f"Unknown crop choice: {value!r}")


def crop_for_class(label: str) -> str | None:
    """Return a supported crop name from a YOLO class label, if present."""
    species = label.split("___", 1)[0]
    token = _token(species)
    for crop, aliases in _CROP_ALIASES.items():
        if token in {_token(alias) for alias in aliases}:
            return crop
    return None


def _label_at(names: Mapping[Any, str] | Sequence[str], index: int) -> str:
    if isinstance(names, Mapping):
        value = names.get(index, names.get(str(index)))
        if value is None:
            raise ValueError(f"Model class names do not contain class index {index}.")
        return str(value)
    try:
        return str(names[index])
    except (IndexError, TypeError) as exc:
        raise ValueError(f"Model class names do not contain class index {index}.") from exc


def _as_float_list(values: Any) -> list[float]:
    if hasattr(values, "detach"):
        values = values.detach()
    if hasattr(values, "cpu"):
        values = values.cpu()
    if hasattr(values, "tolist"):
        values = values.tolist()
    return [float(value) for value in values]


@dataclass(frozen=True)
class RankedClass:
    label: str
    crop: str | None
    condition: str
    confidence: float


@dataclass(frozen=True)
class ClassificationReport:
    selected_crop: str
    status: str
    top_classes: tuple[RankedClass, ...]
    model_class_count: int
    selected_crop_class_count: int
    message: str


def supported_crop_counts(names: Mapping[Any, str] | Sequence[str]) -> dict[str, int]:
    labels = (
        [str(label) for label in names.values()]
        if isinstance(names, Mapping)
        else [str(name) for name in names]
    )
    counts = {crop: 0 for crop in CROP_CHOICES}
    for label in labels:
        crop = crop_for_class(label)
        if crop is not None:
            counts[crop] += 1
    return counts


def make_report(
    names: Mapping[Any, str] | Sequence[str],
    scores: Sequence[float],
    selected_crop: str,
    *,
    top_k: int = 5,
) -> ClassificationReport:
    crop = normalize_crop(selected_crop)
    if not isinstance(top_k, int) or top_k < 1:
        raise ValueError("top_k must be a positive integer.")
    counts = supported_crop_counts(names)
    if counts[crop] == 0:
        return ClassificationReport(
            selected_crop=crop,
            status="unsupported_crop",
            top_classes=(),
            model_class_count=len(names),
            selected_crop_class_count=0,
            message=(
                f"This checkpoint has no {crop} classes. No prediction was run. "
                "Do not interpret another crop's label as a result for this crop."
            ),
        )

    values = _as_float_list(scores)
    if len(values) != len(names):
        raise ValueError(
            f"Model returned {len(values)} scores for {len(names)} named classes."
        )
    if not values or any(not (0.0 <= value <= 1.0) for value in values):
        raise ValueError("Model scores must be a nonempty list of probabilities in [0, 1].")

    ranked_indices = sorted(range(len(values)), key=values.__getitem__, reverse=True)[:top_k]
    ranked: list[RankedClass] = []
    for index in ranked_indices:
        label = _label_at(names, index)
        condition = label.split("___", 1)[1] if "___" in label else label
        ranked.append(
            RankedClass(
                label=label,
                crop=crop_for_class(label),
                condition=condition.replace("_", " "),
                confidence=values[index],
            )
        )

    winner = ranked[0]
    if winner.crop != crop:
        status = "crop_mismatch"
        message = (
            f"The top class belongs to {winner.crop or 'another/unknown crop'}, not {crop}. "
            "Treat this as a crop mismatch; no crop-specific finding is reported."
        )
    else:
        status = "review_required"
        message = (
            "Possible model match only. Confidence is not calibrated for field use; "
            "a person must inspect the leaf. This result does not control rover movement."
        )

    return ClassificationReport(
        selected_crop=crop,
        status=status,
        top_classes=tuple(ranked),
        model_class_count=len(names),
        selected_crop_class_count=counts[crop],
        message=message,
    )


class GreenGuardClassifier:
    """Thin adapter; it never emits motor commands or saves user images."""

    def __init__(self, model: Any):
        self.model = model
        self.names = model.names
        if not isinstance(self.names, (Mapping, Sequence)) or isinstance(self.names, (str, bytes)):
            raise ValueError("The loaded model does not expose a valid class-name list.")
        self.crop_counts = supported_crop_counts(self.names)

    @classmethod
    def load(cls, weights: str | Path) -> "GreenGuardClassifier":
        model_path = Path(weights).expanduser().resolve()
        if not model_path.is_file():
            raise FileNotFoundError(f"Model weights not found: {model_path}")
        # Loading is deferred until the user explicitly starts the app. The model stays local.
        from ultralytics import YOLO

        model = YOLO(str(model_path))
        return cls(model)

    def predict(self, image: Any, crop: str) -> ClassificationReport:
        normalized_crop = normalize_crop(crop)
        if self.crop_counts.get(normalized_crop, 0) == 0:
            return make_report(self.names, [], normalized_crop)
        results = self.model.predict(source=image, verbose=False)
        if not results:
            raise RuntimeError("The model returned no result for this image.")
        probabilities = getattr(results[0], "probs", None)
        if probabilities is None or not hasattr(probabilities, "data"):
            raise RuntimeError("The checkpoint did not return classification probabilities.")
        return make_report(self.names, probabilities.data, normalized_crop)

