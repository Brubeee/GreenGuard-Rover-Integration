"""Offline GreenGuard desktop field notebook for manual photo review."""

from __future__ import annotations

import argparse
import os
import queue
from pathlib import Path
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
from typing import Any
import uuid

try:  # Supports direct script launch and package-based imports.
    from greenguard_classifier import GreenGuardClassifier, normalize_crop
    from inspection_store import InspectionStore, StoreValidationError
    from inspection_workflow import InspectionWorkflow, sha256_file
except ImportError:  # pragma: no cover - selected by package import layout
    from .greenguard_classifier import GreenGuardClassifier, normalize_crop
    from .inspection_store import InspectionStore, StoreValidationError
    from .inspection_workflow import InspectionWorkflow, sha256_file


_CROP_LABELS = {"maize": "Maize (corn)", "wheat": "Wheat", "paddy": "Paddy (rice)"}
_REVIEW_LABELS = {
    "unreviewed": "Unreviewed",
    "check_plant": "Check plant",
    "follow_up": "Follow-up",
    "resolved": "Resolved by farmer",
}
_REVIEW_VALUES = {label: state for state, label in _REVIEW_LABELS.items()}

_COLORS = {
    "background": "#f2f5ef",
    "white": "#ffffff",
    "green": "#173f2d",
    "green_dark": "#102f20",
    "green_soft": "#e5eee5",
    "text": "#1e3127",
    "muted": "#66736b",
    "line": "#dce4dc",
    "amber": "#fbf3dd",
    "red": "#a33f35",
}


def resolve_model_path(cli_path: Path | None, env_value: str | None = None) -> Path | None:
    """Choose an explicit local checkpoint without embedding a user-specific path."""
    if cli_path is not None:
        return cli_path
    configured = (env_value or "").strip()
    return Path(configured) if configured else None


class GreenGuardReviewApp:
    """A local notebook that separates image, model suggestion, and farmer review."""

    def __init__(self, root: tk.Tk, weights: Path | None, data_dir: Path | None = None):
        self.root = root
        self.weights = weights.expanduser() if weights is not None else None
        self.store = InspectionStore(data_dir)
        self.workflow = InspectionWorkflow(self.store)
        self.classifier: GreenGuardClassifier | None = None
        self.model_sha256: str | None = None
        self.model_state = "loading"
        self.ui_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self.closed = False
        self.current_image: Any | None = None
        self.add_photo_tk: Any | None = None
        self.record_photo_tk: Any | None = None
        self.current_source_name = ""
        self.active_field_id: str | None = None
        self.selected_inspection_id: str | None = None
        self.current_ui_operation = ""
        self.location_details_open = False
        self._field_ids_by_label: dict[str, str] = {}
        self._inspection_ids_by_iid: dict[str, str] = {}
        self._record_buttons: dict[str, tk.Button] = {}

        root.title("GreenGuard | Field notebook")
        root.geometry("1180x860")
        root.minsize(980, 740)
        root.configure(bg=_COLORS["background"])

        self._configure_styles()
        self._build_shell()
        self._build_overview_page()
        self._build_add_page()
        self._build_records_page()
        self._refresh_fields()
        self._show_page("overview")

        root.bind_all("<Control-s>", lambda _event: self.save_inspection())
        root.bind_all("<Control-o>", lambda _event: self.choose_image())
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.after(100, self._drain_queue)
        threading.Thread(target=self._load_model, name="greenguard-model-load", daemon=True).start()

    def _configure_styles(self) -> None:
        style = ttk.Style(self.root)
        style.theme_use("clam")
        style.configure("App.TFrame", background=_COLORS["background"])
        style.configure("Card.TFrame", background=_COLORS["white"], relief="flat")
        style.configure("TLabel", background=_COLORS["background"], foreground=_COLORS["text"], font=("Segoe UI", 11))
        style.configure("Card.TLabel", background=_COLORS["white"], foreground=_COLORS["text"], font=("Segoe UI", 11))
        style.configure("Muted.TLabel", background=_COLORS["background"], foreground=_COLORS["muted"], font=("Segoe UI", 10))
        style.configure("CardMuted.TLabel", background=_COLORS["white"], foreground=_COLORS["muted"], font=("Segoe UI", 10))
        style.configure("Brand.TLabel", font=("Segoe UI", 23, "bold"), foreground=_COLORS["green"])
        style.configure("PageTitle.TLabel", font=("Segoe UI", 19, "bold"), foreground=_COLORS["green"])
        style.configure("CardTitle.TLabel", background=_COLORS["white"], font=("Segoe UI", 14, "bold"), foreground=_COLORS["green"])
        style.configure("StatValue.TLabel", background=_COLORS["white"], font=("Segoe UI", 22, "bold"), foreground=_COLORS["green"])
        style.configure("Primary.TButton", font=("Segoe UI", 11, "bold"), padding=(16, 11), background=_COLORS["green"], foreground=_COLORS["white"], borderwidth=0)
        style.map("Primary.TButton", background=[("disabled", "#9eaaa1"), ("pressed", _COLORS["green_dark"]), ("active", _COLORS["green_dark"])], foreground=[("disabled", "#f4f6f4"), ("!disabled", _COLORS["white"])])
        style.configure("Secondary.TButton", font=("Segoe UI", 10, "bold"), padding=(12, 8), background=_COLORS["white"], foreground=_COLORS["green"], borderwidth=1, relief="solid")
        style.map("Secondary.TButton", background=[("active", _COLORS["green_soft"])])
        style.configure("Nav.TButton", font=("Segoe UI", 11, "bold"), padding=(16, 10), background=_COLORS["background"], foreground=_COLORS["muted"], borderwidth=0)
        style.configure("NavActive.TButton", font=("Segoe UI", 11, "bold"), padding=(16, 10), background=_COLORS["green"], foreground=_COLORS["white"], borderwidth=0)
        style.map("NavActive.TButton", background=[("active", _COLORS["green_dark"])])
        style.configure("Field.TCombobox", padding=7, font=("Segoe UI", 11))
        style.configure("Small.TLabel", background=_COLORS["background"], foreground=_COLORS["muted"], font=("Segoe UI", 9))

    def _build_shell(self) -> None:
        shell = ttk.Frame(self.root, style="App.TFrame", padding=(26, 18, 26, 14))
        shell.pack(fill="both", expand=True)
        shell.columnconfigure(0, weight=1)
        shell.rowconfigure(2, weight=1)

        header = ttk.Frame(shell, style="App.TFrame")
        header.grid(row=0, column=0, sticky="ew", pady=(0, 13))
        header.columnconfigure(0, weight=1)
        brand = ttk.Frame(header, style="App.TFrame")
        brand.grid(row=0, column=0, sticky="w")
        ttk.Label(brand, text="GreenGuard", style="Brand.TLabel").pack(anchor="w")
        ttk.Label(brand, text="Field photo notebook", style="Muted.TLabel").pack(anchor="w", pady=(0, 1))

        field_controls = ttk.Frame(header, style="App.TFrame")
        field_controls.grid(row=0, column=1, sticky="e", padx=(18, 0))
        ttk.Label(field_controls, text="CURRENT FIELD", style="Small.TLabel").grid(row=0, column=0, sticky="w", padx=(0, 8))
        self.field_var = tk.StringVar()
        self.field_box = ttk.Combobox(field_controls, textvariable=self.field_var, state="readonly", width=30, style="Field.TCombobox")
        self.field_box.grid(row=1, column=0, sticky="ew", padx=(0, 8))
        self.field_box.bind("<<ComboboxSelected>>", self._on_field_selected)
        ttk.Button(field_controls, text="Create field", style="Secondary.TButton", command=self.create_field).grid(row=1, column=1, sticky="ew")

        navigation = ttk.Frame(shell, style="App.TFrame")
        navigation.grid(row=1, column=0, sticky="ew", pady=(0, 13))
        self.nav_buttons: dict[str, ttk.Button] = {}
        for index, (page_id, label) in enumerate((
            ("overview", "Overview"),
            ("add", "Add photo"),
            ("records", "Field records"),
        )):
            button = ttk.Button(navigation, text=label, style="Nav.TButton", command=lambda p=page_id: self._show_page(p))
            button.grid(row=0, column=index, padx=(0, 6))
            self.nav_buttons[page_id] = button
        ttk.Label(
            navigation,
            text="OFFLINE DESKTOP REVIEW · NO ROVER CONNECTED",
            style="Small.TLabel",
        ).grid(row=0, column=3, sticky="e", padx=(16, 12))
        navigation.columnconfigure(3, weight=1)
        ttk.Button(navigation, text="About", style="Secondary.TButton", command=self.show_about).grid(row=0, column=4)

        self.page_host = ttk.Frame(shell, style="App.TFrame")
        self.page_host.grid(row=2, column=0, sticky="nsew")
        self.page_host.rowconfigure(0, weight=1)
        self.page_host.columnconfigure(0, weight=1)
        self.pages: dict[str, ttk.Frame] = {}

        footer = ttk.Frame(shell, style="App.TFrame")
        footer.grid(row=3, column=0, sticky="ew", pady=(11, 0))
        footer.columnconfigure(0, weight=1)
        self.action_var = tk.StringVar(value="Create a field to begin, then add a photo.")
        ttk.Label(footer, textvariable=self.action_var, style="Muted.TLabel", wraplength=1000).grid(row=0, column=0, sticky="w")
        self.model_var = tk.StringVar(value="Checking optional local model…")
        ttk.Label(footer, textvariable=self.model_var, style="Small.TLabel").grid(row=1, column=0, sticky="w", pady=(3, 0))

    def _new_page(self, page_id: str) -> ttk.Frame:
        page = ttk.Frame(self.page_host, style="App.TFrame")
        page.grid(row=0, column=0, sticky="nsew")
        self.pages[page_id] = page
        return page

    def _show_page(self, page_id: str) -> None:
        page = self.pages.get(page_id)
        if page is None:
            return
        page.tkraise()
        self.current_page = page_id
        for key, button in self.nav_buttons.items():
            button.configure(style="NavActive.TButton" if key == page_id else "Nav.TButton")

    def _build_overview_page(self) -> None:
        page = self._new_page("overview")
        page.columnconfigure(0, weight=1)
        ttk.Label(page, text="Field overview", style="PageTitle.TLabel").grid(row=0, column=0, sticky="w", pady=(2, 13))

        stats = ttk.Frame(page, style="App.TFrame")
        stats.grid(row=1, column=0, sticky="ew", pady=(0, 13))
        for column in range(3):
            stats.columnconfigure(column, weight=1, uniform="overview-stat")
        self.overview_field_var = tk.StringVar(value="No field selected")
        self.overview_crop_var = tk.StringVar(value="Choose a field to start")
        self.overview_count_var = tk.StringVar(value="0")
        self.overview_review_var = tk.StringVar(value="0")
        self._stat_card(stats, 0, "Current field", self.overview_field_var, self.overview_crop_var)
        self._stat_card(stats, 1, "Saved records", self.overview_count_var, "In this field")
        self._stat_card(stats, 2, "Open farmer reviews", self.overview_review_var, "Unreviewed or follow-up")

        flow_card = ttk.Frame(page, style="Card.TFrame", padding=(22, 18))
        flow_card.grid(row=2, column=0, sticky="ew", pady=(0, 13))
        flow_card.columnconfigure(0, weight=1)
        ttk.Label(flow_card, text="A simple field routine", style="CardTitle.TLabel").grid(row=0, column=0, sticky="w")
        ttk.Label(
            flow_card,
            text="Add a photo and your note. Review any local model suggestion, then record what you decide to check.",
            style="Card.TLabel",
            wraplength=700,
        ).grid(row=1, column=0, sticky="w", pady=(7, 14))
        flow_actions = ttk.Frame(flow_card, style="Card.TFrame")
        flow_actions.grid(row=2, column=0, sticky="w")
        ttk.Button(flow_actions, text="Add a field photo", style="Primary.TButton", command=lambda: self._show_page("add")).pack(side="left")
        ttk.Button(flow_actions, text="Browse field records", style="Secondary.TButton", command=lambda: self._show_page("records")).pack(side="left", padx=(9, 0))

        recent = ttk.Frame(page, style="Card.TFrame", padding=(22, 17))
        recent.grid(row=3, column=0, sticky="ew")
        recent.columnconfigure(0, weight=1)
        ttk.Label(recent, text="Recent field activity", style="CardTitle.TLabel").grid(row=0, column=0, sticky="w")
        self.recent_var = tk.StringVar(value="No saved records in this field yet.")
        ttk.Label(recent, textvariable=self.recent_var, style="Card.TLabel", wraplength=800).grid(row=1, column=0, sticky="w", pady=(7, 0))

    @staticmethod
    def _stat_card(parent: ttk.Frame, column: int, title: str, value: tk.StringVar, detail: str | tk.StringVar) -> None:
        card = ttk.Frame(parent, style="Card.TFrame", padding=(17, 14))
        card.grid(row=0, column=column, sticky="nsew", padx=(0 if column == 0 else 7, 7 if column < 2 else 0))
        ttk.Label(card, text=title, style="CardMuted.TLabel").pack(anchor="w")
        ttk.Label(card, textvariable=value, style="StatValue.TLabel").pack(anchor="w", pady=(7, 0))
        if isinstance(detail, tk.StringVar):
            ttk.Label(card, textvariable=detail, style="CardMuted.TLabel", wraplength=290).pack(anchor="w", pady=(3, 0))
        else:
            ttk.Label(card, text=detail, style="CardMuted.TLabel", wraplength=290).pack(anchor="w", pady=(3, 0))

    def _build_add_page(self) -> None:
        page = self._new_page("add")
        page.columnconfigure(0, weight=1)
        page.rowconfigure(1, weight=1)
        heading = ttk.Frame(page, style="App.TFrame")
        heading.grid(row=0, column=0, sticky="ew", pady=(2, 12))
        heading.columnconfigure(0, weight=1)
        ttk.Label(heading, text="Add a field photo", style="PageTitle.TLabel").grid(row=0, column=0, sticky="w")
        self.add_crop_var = tk.StringVar(value="Choose a field")
        ttk.Label(heading, textvariable=self.add_crop_var, style="Muted.TLabel").grid(row=0, column=1, sticky="e")

        content = ttk.Panedwindow(page, orient="horizontal")
        content.grid(row=1, column=0, sticky="nsew")
        photo_card = ttk.Frame(content, style="Card.TFrame", padding=16)
        form_card = ttk.Frame(content, style="Card.TFrame", padding=18)
        content.add(photo_card, weight=1)
        content.add(form_card, weight=1)
        photo_card.rowconfigure(1, weight=1)
        photo_card.columnconfigure(0, weight=1)
        ttk.Label(photo_card, text="PHOTO", style="CardMuted.TLabel").grid(row=0, column=0, sticky="w", pady=(0, 8))
        self.choose_button = ttk.Button(photo_card, text="Choose a photo…", style="Secondary.TButton", command=self.choose_image)
        self.choose_button.grid(row=0, column=1, sticky="e", pady=(0, 8))
        self.preview = ttk.Label(
            photo_card,
            text="No photo selected\n\nChoose an image from this computer.",
            anchor="center",
            justify="center",
            style="CardMuted.TLabel",
            padding=12,
        )
        self.preview.grid(row=1, column=0, columnspan=2, sticky="nsew")
        self.photo_name_var = tk.StringVar(value="Your original photo stays unchanged.")
        ttk.Label(photo_card, textvariable=self.photo_name_var, style="CardMuted.TLabel", wraplength=460).grid(
            row=2, column=0, columnspan=2, sticky="w", pady=(9, 0)
        )

        form_card.columnconfigure(0, weight=1)
        ttk.Label(form_card, text="Your field note", style="CardTitle.TLabel").grid(row=0, column=0, sticky="w")
        ttk.Label(form_card, text="Add what you noticed. This is your observation.", style="CardMuted.TLabel").grid(row=1, column=0, sticky="w", pady=(4, 6))
        self.note_text = tk.Text(
            form_card,
            height=4,
            wrap="word",
            font=("Segoe UI", 11),
            background=_COLORS["white"],
            foreground=_COLORS["text"],
            relief="solid",
            borderwidth=1,
            highlightthickness=1,
            highlightbackground=_COLORS["line"],
            highlightcolor=_COLORS["green"],
            padx=9,
            pady=8,
            undo=True,
        )
        self.note_text.grid(row=2, column=0, sticky="ew", pady=(0, 13))

        ttk.Label(form_card, text="Row details (optional)", style="CardTitle.TLabel").grid(row=3, column=0, sticky="w")
        row_frame = ttk.Frame(form_card, style="Card.TFrame")
        row_frame.grid(row=4, column=0, sticky="ew", pady=(5, 12))
        row_frame.columnconfigure(0, weight=1)
        row_frame.columnconfigure(1, weight=1)
        ttk.Label(row_frame, text="Row label", style="CardMuted.TLabel").grid(row=0, column=0, sticky="w", padx=(0, 8))
        ttk.Label(row_frame, text="Distance from row start (m)", style="CardMuted.TLabel").grid(row=0, column=1, sticky="w")
        self.row_var = tk.StringVar()
        self.distance_var = tk.StringVar()
        ttk.Entry(row_frame, textvariable=self.row_var, font=("Segoe UI", 11)).grid(row=1, column=0, sticky="ew", padx=(0, 8), pady=(3, 0))
        ttk.Entry(row_frame, textvariable=self.distance_var, font=("Segoe UI", 11)).grid(row=1, column=1, sticky="ew", pady=(3, 0))

        self.location_toggle = ttk.Button(
            form_card,
            text="＋ Add optional location details",
            style="Secondary.TButton",
            command=self.toggle_location_details,
        )
        self.location_toggle.grid(row=5, column=0, sticky="w", pady=(0, 7))
        self.location_frame = ttk.Frame(form_card, style="Card.TFrame")
        self.location_frame.columnconfigure(0, weight=1)
        self.location_frame.columnconfigure(1, weight=1)
        self.latitude_var = tk.StringVar()
        self.longitude_var = tk.StringVar()
        self.accuracy_var = tk.StringVar()
        for column, label, variable in (
            (0, "Latitude (manual)", self.latitude_var),
            (1, "Longitude (manual)", self.longitude_var),
        ):
            ttk.Label(self.location_frame, text=label, style="CardMuted.TLabel").grid(row=0, column=column, sticky="w", padx=(0, 8))
            ttk.Entry(self.location_frame, textvariable=variable, font=("Segoe UI", 11)).grid(row=1, column=column, sticky="ew", padx=(0, 8), pady=(3, 8))
        ttk.Label(self.location_frame, text="Accuracy (m, optional)", style="CardMuted.TLabel").grid(row=2, column=0, sticky="w")
        self.location_source_var = tk.StringVar(value="Manual entry")
        ttk.Entry(self.location_frame, textvariable=self.accuracy_var, font=("Segoe UI", 11)).grid(row=3, column=0, sticky="ew", padx=(0, 8), pady=(3, 7))
        ttk.Label(
            self.location_frame,
            text="GreenGuard does not read GPS or device location.",
            style="CardMuted.TLabel",
            wraplength=400,
        ).grid(row=4, column=0, columnspan=2, sticky="w", pady=(0, 9))

        self.save_button = ttk.Button(form_card, text="Save inspection", style="Primary.TButton", command=self.save_inspection)
        self.save_button.grid(row=7, column=0, sticky="ew", pady=(8, 7))
        ttk.Label(
            form_card,
            text="The photo is saved locally. Any model result is a suggestion for your review.",
            style="CardMuted.TLabel",
            wraplength=480,
        ).grid(row=8, column=0, sticky="w")

    def _build_records_page(self) -> None:
        page = self._new_page("records")
        page.columnconfigure(0, weight=1)
        page.rowconfigure(1, weight=1)
        heading = ttk.Frame(page, style="App.TFrame")
        heading.grid(row=0, column=0, sticky="ew", pady=(2, 12))
        heading.columnconfigure(0, weight=1)
        ttk.Label(heading, text="Field records", style="PageTitle.TLabel").grid(row=0, column=0, sticky="w")
        self.records_field_var = tk.StringVar(value="Choose a field to see its records")
        ttk.Label(heading, textvariable=self.records_field_var, style="Muted.TLabel").grid(row=0, column=1, sticky="e", padx=(10, 12))
        self.export_button = ttk.Button(heading, text="Export field…", style="Secondary.TButton", command=self.export_selected_field)
        self.export_button.grid(row=0, column=2, sticky="e")

        content = ttk.Frame(page, style="App.TFrame")
        content.grid(row=1, column=0, sticky="nsew")
        content.columnconfigure(0, weight=1, uniform="records-columns")
        content.columnconfigure(1, weight=2, uniform="records-columns")
        content.rowconfigure(0, weight=1)

        list_card = ttk.Frame(content, style="Card.TFrame", padding=(13, 13))
        list_card.grid(row=0, column=0, sticky="nsew", padx=(0, 9))
        list_card.columnconfigure(0, weight=1)
        list_card.rowconfigure(1, weight=1)
        ttk.Label(list_card, text="Inspection history", style="CardTitle.TLabel").grid(row=0, column=0, sticky="w", pady=(0, 9))
        list_shell = ttk.Frame(list_card, style="Card.TFrame")
        list_shell.grid(row=1, column=0, sticky="nsew")
        list_shell.columnconfigure(0, weight=1)
        list_shell.rowconfigure(0, weight=1)
        self.records_canvas = tk.Canvas(list_shell, background=_COLORS["white"], highlightthickness=0, borderwidth=0)
        self.records_canvas.grid(row=0, column=0, sticky="nsew")
        list_scroll = ttk.Scrollbar(list_shell, orient="vertical", command=self.records_canvas.yview)
        list_scroll.grid(row=0, column=1, sticky="ns")
        self.records_canvas.configure(yscrollcommand=list_scroll.set)
        self.records_list = ttk.Frame(self.records_canvas, style="Card.TFrame")
        self.records_window = self.records_canvas.create_window((0, 0), window=self.records_list, anchor="nw")
        self.records_list.bind("<Configure>", lambda _event: self.records_canvas.configure(scrollregion=self.records_canvas.bbox("all")))
        self.records_canvas.bind("<Configure>", lambda event: self.records_canvas.itemconfigure(self.records_window, width=event.width))

        detail_shell = ttk.Frame(content, style="App.TFrame")
        detail_shell.grid(row=0, column=1, sticky="nsew", padx=(9, 0))
        detail_shell.columnconfigure(0, weight=1)
        detail_shell.rowconfigure(0, weight=1)
        detail_canvas = tk.Canvas(detail_shell, background=_COLORS["background"], highlightthickness=0, borderwidth=0)
        detail_canvas.grid(row=0, column=0, sticky="nsew")
        detail_scroll = ttk.Scrollbar(detail_shell, orient="vertical", command=detail_canvas.yview)
        detail_scroll.grid(row=0, column=1, sticky="ns")
        detail_canvas.configure(yscrollcommand=detail_scroll.set)
        self.record_detail = ttk.Frame(detail_canvas, style="App.TFrame")
        self.record_detail_window = detail_canvas.create_window((0, 0), window=self.record_detail, anchor="nw")
        self.record_detail.bind("<Configure>", lambda _event: detail_canvas.configure(scrollregion=detail_canvas.bbox("all")))
        detail_canvas.bind("<Configure>", lambda event: detail_canvas.itemconfigure(self.record_detail_window, width=event.width))
        self.record_detail_canvas = detail_canvas
        self.record_detail.columnconfigure(0, weight=1)

        photo_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 12))
        photo_card.grid(row=0, column=0, sticky="ew", pady=(0, 9))
        photo_card.columnconfigure(0, weight=1)
        ttk.Label(photo_card, text="SELECTED FIELD PHOTO", style="CardMuted.TLabel").grid(row=0, column=0, sticky="w")
        self.record_photo = ttk.Label(
            photo_card,
            text="Choose a record to view its photo",
            anchor="center",
            justify="center",
            style="CardMuted.TLabel",
            padding=8,
        )
        self.record_photo.grid(row=1, column=0, sticky="ew", pady=(7, 7))
        photo_actions = ttk.Frame(photo_card, style="Card.TFrame")
        photo_actions.grid(row=2, column=0, sticky="ew")
        self.record_photo_caption = tk.StringVar(value="")
        ttk.Label(photo_actions, textvariable=self.record_photo_caption, style="CardMuted.TLabel").pack(side="left", fill="x", expand=True)
        ttk.Button(photo_actions, text="Open larger photo", style="Secondary.TButton", command=self.view_selected_photo).pack(side="right")

        action_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 12))
        action_card.grid(row=1, column=0, sticky="ew", pady=(0, 9))
        ttk.Label(action_card, text="NEXT STEP", style="CardMuted.TLabel").pack(anchor="w")
        self.next_action_var = tk.StringVar(value="Choose a saved record. GreenGuard will show a simple review step here.")
        ttk.Label(action_card, textvariable=self.next_action_var, style="CardTitle.TLabel", wraplength=560).pack(anchor="w", pady=(5, 0))

        model_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 12))
        model_card.grid(row=2, column=0, sticky="ew", pady=(0, 9))
        ttk.Label(model_card, text="MODEL SUGGESTION", style="CardMuted.TLabel").pack(anchor="w")
        self.model_message_var = tk.StringVar(value="No saved model suggestion is selected.")
        ttk.Label(model_card, textvariable=self.model_message_var, style="Card.TLabel", wraplength=560).pack(anchor="w", pady=(5, 5))
        self.model_classes_var = tk.StringVar(value="")
        ttk.Label(model_card, textvariable=self.model_classes_var, style="CardMuted.TLabel", wraplength=560, justify="left").pack(anchor="w")

        observation_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 12))
        observation_card.grid(row=3, column=0, sticky="ew", pady=(0, 9))
        ttk.Label(observation_card, text="YOUR FIELD NOTE", style="CardMuted.TLabel").pack(anchor="w")
        self.observation_var = tk.StringVar(value="No record selected.")
        ttk.Label(observation_card, textvariable=self.observation_var, style="Card.TLabel", wraplength=560, justify="left").pack(anchor="w", pady=(5, 0))

        review_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 12))
        review_card.grid(row=4, column=0, sticky="ew", pady=(0, 9))
        review_card.columnconfigure(1, weight=1)
        ttk.Label(review_card, text="YOUR REVIEW", style="CardTitle.TLabel").grid(row=0, column=0, columnspan=3, sticky="w", pady=(0, 7))
        ttk.Label(review_card, text="Status", style="CardMuted.TLabel").grid(row=1, column=0, sticky="w", padx=(0, 7))
        self.review_var = tk.StringVar(value=_REVIEW_LABELS["unreviewed"])
        self.review_box = ttk.Combobox(review_card, textvariable=self.review_var, state="readonly", values=tuple(_REVIEW_VALUES), width=22)
        self.review_box.grid(row=1, column=1, sticky="w", padx=(0, 7))
        self.review_note_var = tk.StringVar()
        ttk.Entry(review_card, textvariable=self.review_note_var, font=("Segoe UI", 10)).grid(row=2, column=0, columnspan=2, sticky="ew", pady=(8, 7))
        ttk.Button(review_card, text="Save review", style="Primary.TButton", command=self.save_review).grid(row=1, column=2, rowspan=2, sticky="e")
        ttk.Label(review_card, text="This is your decision; it does not change the model result.", style="CardMuted.TLabel", wraplength=520).grid(row=3, column=0, columnspan=3, sticky="w")

        delete_card = ttk.Frame(self.record_detail, style="Card.TFrame", padding=(14, 10))
        delete_card.grid(row=5, column=0, sticky="ew")
        delete_card.columnconfigure(0, weight=1)
        ttk.Label(delete_card, text="REMOVE THIS RECORD", style="CardMuted.TLabel").grid(row=0, column=0, sticky="w")
        ttk.Label(delete_card, text="Deletes one inspection and its saved photo copy.", style="CardMuted.TLabel").grid(row=1, column=0, sticky="w", pady=(3, 0))
        self.delete_button = ttk.Button(delete_card, text="Delete record…", command=self.delete_selected_inspection)
        self.delete_button.grid(row=0, column=1, rowspan=2, sticky="e", padx=(10, 0))

        self._set_selected_detail(None)

    def _refresh_fields(self, select_id: str | None = None) -> None:
        fields = self.store.list_fields()
        self._field_ids_by_label.clear()
        labels: list[str] = []
        for field in fields:
            label = f"{field['name']} · {_CROP_LABELS[field['crop']]} ({field['id'][:4]})"
            while label in self._field_ids_by_label:
                label += "·"
            labels.append(label)
            self._field_ids_by_label[label] = field["id"]
        self.field_box.configure(values=labels)
        if not fields:
            self.field_var.set("")
            self.active_field_id = None
            self.add_crop_var.set("Create a field to start")
            self.records_field_var.set("No field selected")
        else:
            match = next((label for label in labels if self._field_ids_by_label[label] == select_id), None)
            if match is None and self.active_field_id in self._field_ids_by_label.values():
                match = next(label for label in labels if self._field_ids_by_label[label] == self.active_field_id)
            if match is None:
                match = labels[0]
            self.field_var.set(match)
            self.active_field_id = self._field_ids_by_label[match]
            selected = next(field for field in fields if field["id"] == self.active_field_id)
            self.add_crop_var.set(f"Crop: {_CROP_LABELS[selected['crop']]}")
            self.records_field_var.set(f"{selected['name']} · {_CROP_LABELS[selected['crop']]}")
        self.export_button.configure(state="normal" if self.active_field_id else "disabled")
        self.save_button.configure(state="normal" if self.active_field_id and self.current_image is not None else "disabled")
        self._refresh_inspections()
        self._refresh_overview()

    def _on_field_selected(self, _event: Any = None) -> None:
        self.active_field_id = self._field_ids_by_label.get(self.field_var.get())
        self.current_ui_operation = uuid.uuid4().hex
        field = self.store.get_field(self.active_field_id) if self.active_field_id else None
        self.add_crop_var.set(f"Crop: {_CROP_LABELS[field['crop']]}" if field else "Create a field to start")
        self.records_field_var.set(f"{field['name']} · {_CROP_LABELS[field['crop']]}" if field else "No field selected")
        self.export_button.configure(state="normal" if field else "disabled")
        self.save_button.configure(state="normal" if field and self.current_image is not None else "disabled")
        self._refresh_inspections()
        self._refresh_overview()

    def create_field(self) -> None:
        dialog = tk.Toplevel(self.root)
        dialog.title("Create field")
        dialog.transient(self.root)
        dialog.grab_set()
        dialog.resizable(False, False)
        dialog.configure(bg=_COLORS["background"])
        frame = ttk.Frame(dialog, style="App.TFrame", padding=20)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text="Create a field", style="PageTitle.TLabel").grid(row=0, column=0, columnspan=2, sticky="w", pady=(0, 12))
        ttk.Label(frame, text="Field name").grid(row=1, column=0, sticky="w", pady=5, padx=(0, 12))
        name_var = tk.StringVar()
        name_entry = ttk.Entry(frame, textvariable=name_var, width=36, font=("Segoe UI", 11))
        name_entry.grid(row=1, column=1, sticky="ew", pady=5)
        ttk.Label(frame, text="Crop").grid(row=2, column=0, sticky="w", pady=5, padx=(0, 12))
        crop_var = tk.StringVar(value=_CROP_LABELS["maize"])
        crop_box = ttk.Combobox(frame, textvariable=crop_var, state="readonly", values=tuple(_CROP_LABELS.values()), width=32)
        crop_box.grid(row=2, column=1, sticky="ew", pady=5)
        frame.columnconfigure(1, weight=1)

        def save() -> None:
            try:
                record = self.store.create_field(name_var.get(), normalize_crop(crop_var.get()))
            except (ValueError, StoreValidationError) as exc:
                messagebox.showerror("Could not create field", str(exc), parent=dialog)
                return
            dialog.destroy()
            self._refresh_fields(record["id"])
            self.action_var.set(f"Field ready: {record['name']} · {_CROP_LABELS[record['crop']]}")

        buttons = ttk.Frame(frame, style="App.TFrame")
        buttons.grid(row=3, column=0, columnspan=2, sticky="e", pady=(15, 0))
        ttk.Button(buttons, text="Cancel", style="Secondary.TButton", command=dialog.destroy).pack(side="right", padx=(7, 0))
        ttk.Button(buttons, text="Create field", style="Primary.TButton", command=save).pack(side="right")
        name_entry.focus_set()
        dialog.bind("<Return>", lambda _event: save())

    def choose_image(self) -> None:
        chosen = filedialog.askopenfilename(
            parent=self.root,
            title="Choose a crop photo",
            filetypes=(("Image files", "*.png *.jpg *.jpeg *.bmp *.webp *.tif *.tiff"), ("All files", "*.*")),
        )
        if not chosen:
            return
        try:
            from PIL import Image, ImageOps, ImageTk

            with Image.open(chosen) as source:
                source.seek(0)
                source.load()
                image = ImageOps.exif_transpose(source).convert("RGB")
            preview = image.copy()
            preview.thumbnail((620, 500))
            if self.current_image is not None:
                self.current_image.close()
            self.current_image = image
            self.add_photo_tk = ImageTk.PhotoImage(preview)
            self.preview.configure(image=self.add_photo_tk, text="")
            self.current_source_name = Path(chosen).name
            self.photo_name_var.set(f"{self.current_source_name} · {image.width} × {image.height} px")
            self.current_ui_operation = uuid.uuid4().hex
            self.save_button.configure(state="normal" if self.active_field_id else "disabled")
            self.action_var.set("Photo ready. Add a note if useful, then save this field inspection.")
            preview.close()
        except Exception as exc:
            if self.current_image is not None:
                self.current_image.close()
            self.current_image = None
            self.current_source_name = ""
            self.preview.configure(image="", text="This photo could not be opened. Choose another image.")
            self.add_photo_tk = None
            self.photo_name_var.set("No photo selected.")
            self.save_button.configure(state="disabled")
            messagebox.showerror("Could not open photo", f"The image could not be read ({type(exc).__name__}).", parent=self.root)

    def save_inspection(self) -> None:
        if self.active_field_id is None:
            self.action_var.set("Create or choose a field before saving.")
            self._show_page("overview")
            return
        if self.current_image is None:
            self.action_var.set("Choose a photo before saving an inspection.")
            self._show_page("add")
            return
        try:
            selected_field = self.store.get_field(self.active_field_id)
            if selected_field is None:
                raise StoreValidationError("Choose an existing field before saving an inspection.")
            image_snapshot = self.current_image.copy()
            details = {
                "note": self.note_text.get("1.0", "end-1c"),
                "row_label": self.row_var.get(),
                "row_distance_m": self.distance_var.get(),
                "location_source": self.location_source_var.get() if self.latitude_var.get() or self.longitude_var.get() or self.accuracy_var.get() else None,
                "latitude": self.latitude_var.get(),
                "longitude": self.longitude_var.get(),
                "location_accuracy_m": self.accuracy_var.get(),
            }
            operation = uuid.uuid4().hex
            self.current_ui_operation = operation
            self.save_button.configure(state="disabled")
            self.action_var.set("Saving this inspection on your computer…")
            classifier = self.classifier if self.model_state == "ready" else None
            model_sha = self.model_sha256 if classifier is not None else None
            field_id = self.active_field_id

            def work() -> None:
                try:
                    record = self.workflow.save_inspection(
                        field_id=field_id,
                        photo_source=image_snapshot,
                        classifier=classifier,
                        model_sha256=model_sha,
                        on_saved=lambda saved: self.ui_queue.put(("record_saved", (operation, saved))),
                        **details,
                    )
                    self.ui_queue.put(("save_done", (operation, record, None)))
                except Exception as exc:
                    self.ui_queue.put(("save_done", (operation, None, exc)))
                finally:
                    image_snapshot.close()

            threading.Thread(target=work, name=f"greenguard-save-{operation[:8]}", daemon=True).start()
        except Exception as exc:
            self.action_var.set(f"Could not start save: {type(exc).__name__}.")

    def _record_saved(self, operation: str, record: dict[str, Any]) -> None:
        self._refresh_inspections(record["id"] if record["field_id"] == self.active_field_id else None)
        if self.current_ui_operation != operation:
            return
        if self.current_image is not None:
            self.current_image.close()
        self.current_image = None
        self.current_source_name = ""
        self.add_photo_tk = None
        self.preview.configure(image="", text="No photo selected\n\nChoose an image from this computer.")
        self.photo_name_var.set("Your original photo stays unchanged.")
        self.note_text.delete("1.0", "end")
        self.row_var.set("")
        self.distance_var.set("")
        self.latitude_var.set("")
        self.longitude_var.set("")
        self.accuracy_var.set("")
        self.current_ui_operation = uuid.uuid4().hex
        self._show_page("records")
        self.action_var.set("Inspection saved. Review the photo and record your own next check.")
        self.save_button.configure(state="normal" if self.active_field_id else "disabled")

    def _save_done(self, operation: str, record: dict[str, Any] | None, error: Exception | None) -> None:
        if error is not None:
            self.save_button.configure(state="normal" if self.active_field_id and self.current_image is not None else "disabled")
            if self.current_ui_operation == operation:
                self.action_var.set("Inspection was not saved. Check the values and try again.")
                messagebox.showerror("Could not save inspection", str(error), parent=self.root)
            return
        assert record is not None
        self._refresh_inspections(record["id"] if record["field_id"] == self.active_field_id else None)
        self._refresh_overview()
        if self.current_ui_operation == operation:
            self.action_var.set("Inspection saved.")

    def _drain_queue(self) -> None:
        if self.closed:
            return
        while True:
            try:
                kind, payload = self.ui_queue.get_nowait()
            except queue.Empty:
                break
            if kind == "model_loaded":
                self._model_loaded(payload)
            elif kind == "record_saved":
                self._record_saved(*payload)
            elif kind == "save_done":
                self._save_done(*payload)
        self.root.after(100, self._drain_queue)

    def _load_model(self) -> None:
        if self.weights is None:
            self.ui_queue.put(("model_loaded", (None, None, "No local checkpoint configured")))
            return
        try:
            classifier = GreenGuardClassifier.load(self.weights)
            digest = sha256_file(self.weights)
            self.ui_queue.put(("model_loaded", (classifier, digest, None)))
        except Exception as exc:
            self.ui_queue.put(("model_loaded", (None, None, f"{type(exc).__name__}: {exc}")))

    def _model_loaded(self, result: tuple[Any, str | None, str | None]) -> None:
        classifier, digest, error = result
        if error:
            self.model_state = "unavailable"
            self.classifier = None
            self.model_sha256 = None
            self.model_var.set("Photo suggestions unavailable · manual field records still work")
        else:
            self.model_state = "ready"
            self.classifier = classifier
            self.model_sha256 = digest
            counts = classifier.crop_counts
            supported = [label for crop, label in _CROP_LABELS.items() if counts.get(crop, 0) > 0]
            unsupported = [label for crop, label in _CROP_LABELS.items() if counts.get(crop, 0) <= 0]
            if not supported:
                status = "No crop photo suggestions available · records save manually"
            elif unsupported:
                status = f"Photo suggestions for {', '.join(supported)} · other crops save manually"
            else:
                status = "Photo suggestions available · check each result"
            self.model_var.set(status)
        self._refresh_overview()

    def _refresh_overview(self) -> None:
        if not self.active_field_id:
            self.overview_field_var.set("No field selected")
            self.overview_crop_var.set("Create a field to start")
            self.overview_count_var.set("0")
            self.overview_review_var.set("0")
            self.recent_var.set("No saved records in this field yet.")
            return
        field = self.store.get_field(self.active_field_id)
        if field is None:
            return
        records = self.store.list_inspections(field["id"])
        open_reviews = sum(record["review_state"] != "resolved" for record in records)
        self.overview_field_var.set(field["name"])
        self.overview_crop_var.set(_CROP_LABELS[field["crop"]])
        self.overview_count_var.set(str(len(records)))
        self.overview_review_var.set(str(open_reviews))
        if not records:
            self.recent_var.set("No saved records in this field yet. Add a photo when you are ready.")
        else:
            latest = records[0]
            date = latest["created_at"].replace("T", " ").replace("+00:00", " UTC")
            review = _REVIEW_LABELS.get(latest["review_state"], latest["review_state"])
            self.recent_var.set(f"Latest photo · {date} · {review}. Open Field records to see the photo and your notes.")

    def _model_details(self) -> str:
        if self.model_state == "ready" and self.classifier is not None:
            counts = self.classifier.crop_counts
            crop_lines = ", ".join(
                f"{_CROP_LABELS[crop]}: {count}"
                for crop, count in counts.items()
            )
            model_line = (
                f"Model loaded: {self.weights}\n"
                f"Classes by crop: {crop_lines}. Crops with no classes are saved as manual records.\n"
            )
        elif self.model_state == "loading":
            model_line = f"Model path being checked: {self.weights}\n"
        else:
            model_line = f"Model not available at: {self.weights}\nManual records remain available without it.\n"
        return (
            "GreenGuard desktop photo notebook\n\n"
            "This build saves imported photos and farmer notes locally. It does not connect to the rover, capture from a phone, read GPS, send alerts, or command movement. Coordinates are only stored when typed in by the user.\n\n"
            + model_line
            + "The configured classifier is a whole-image model. It has no lesion boxes or severity measurement; a score is not a diagnosis, treatment recommendation, or assurance that a plant is healthy.\n\n"
            + f"Local records folder: {self.store.root}\n\n"
            + "The checkpoint stays outside the project. Its metadata identifies AGPL-3.0; training-data provenance and redistribution rights have not been confirmed. Review software/MODEL_CARD.md before sharing model files."
        )

    def show_about(self) -> None:
        dialog = tk.Toplevel(self.root)
        dialog.title("About GreenGuard")
        dialog.transient(self.root)
        dialog.geometry("650x530")
        dialog.minsize(560, 420)
        frame = ttk.Frame(dialog, style="App.TFrame", padding=22)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text="About this prototype", style="PageTitle.TLabel").pack(anchor="w", pady=(0, 11))
        body_shell = ttk.Frame(frame, style="App.TFrame")
        body_shell.pack(fill="both", expand=True)
        body_shell.columnconfigure(0, weight=1)
        body_shell.rowconfigure(0, weight=1)
        body = tk.Text(
            body_shell,
            wrap="word",
            font=("Segoe UI", 11),
            background=_COLORS["white"],
            foreground=_COLORS["text"],
            relief="solid",
            borderwidth=1,
            highlightthickness=1,
            highlightbackground=_COLORS["line"],
            padx=13,
            pady=12,
        )
        body.grid(row=0, column=0, sticky="nsew")
        body_scroll = ttk.Scrollbar(body_shell, orient="vertical", command=body.yview)
        body_scroll.grid(row=0, column=1, sticky="ns")
        body.configure(yscrollcommand=body_scroll.set)
        body.insert("1.0", self._model_details())
        body.configure(state="disabled")
        ttk.Button(frame, text="Done", style="Primary.TButton", command=dialog.destroy).pack(anchor="e", pady=(12, 0))

    def toggle_location_details(self) -> None:
        if self.location_details_open:
            self.location_frame.grid_remove()
            self.location_toggle.configure(text="＋ Add optional location details")
        else:
            self.location_frame.grid(row=6, column=0, sticky="ew", pady=(0, 6))
            self.location_toggle.configure(text="− Hide location details")
        self.location_details_open = not self.location_details_open

    def _refresh_inspections(self, select_id: str | None = None) -> None:
        for child in self.records_list.winfo_children():
            child.destroy()
        self._record_buttons.clear()
        self._inspection_ids_by_iid.clear()
        if not self.active_field_id:
            self.selected_inspection_id = None
            self._set_selected_detail(None)
            return
        records = self.store.list_inspections(self.active_field_id)
        record_ids = {record["id"] for record in records}
        target_id = select_id if select_id in record_ids else None
        if target_id is None and self.selected_inspection_id in record_ids:
            target_id = self.selected_inspection_id
        if target_id is None and records:
            target_id = records[0]["id"]
        if not records:
            ttk.Label(
                self.records_list,
                text="No field photos yet. Add the first record when you are ready.",
                style="CardMuted.TLabel",
                wraplength=250,
            ).pack(fill="x", pady=8)
            ttk.Button(self.records_list, text="Add a photo", style="Primary.TButton", command=lambda: self._show_page("add")).pack(anchor="w", pady=6)
            self.selected_inspection_id = None
            self._set_selected_detail(None)
            return
        for record in records:
            self._inspection_ids_by_iid[record["id"]] = record["id"]
            status = _REVIEW_LABELS.get(record["review_state"], record["review_state"])
            when = record["created_at"].replace("T", " ").replace("+00:00", " UTC")
            row = record["row_label"] or "No row label"
            model_status = record["report"].get("status", record["analysis_state"]).replace("_", " ").title()
            text = f"{status}\n{when}\n{_CROP_LABELS[record['crop']]} · {row}\nModel: {model_status}"
            selected = record["id"] == target_id
            card = tk.Button(
                self.records_list,
                text=text,
                anchor="w",
                justify="left",
                font=("Segoe UI", 10, "bold" if selected else "normal"),
                foreground=_COLORS["green"] if selected else _COLORS["text"],
                background=_COLORS["green_soft"] if selected else _COLORS["white"],
                activebackground=_COLORS["green_soft"],
                activeforeground=_COLORS["green"],
                relief="flat",
                borderwidth=0,
                highlightthickness=1,
                highlightbackground=_COLORS["line"],
                highlightcolor=_COLORS["green"],
                wraplength=250,
                padx=12,
                pady=11,
                takefocus=True,
                command=lambda record_id=record["id"]: self._select_record(record_id),
            )
            card.pack(fill="x", pady=(0, 7))
            self._record_buttons[record["id"]] = card
        self.records_canvas.configure(scrollregion=self.records_canvas.bbox("all"))
        if target_id:
            self._show_inspection(target_id)
        else:
            self._set_selected_detail(None)

    def _select_record(self, inspection_id: str) -> None:
        self._refresh_inspections(select_id=inspection_id)

    def _set_selected_detail(self, record: dict[str, Any] | None) -> None:
        if record is None:
            self.record_photo_tk = None
            self.record_photo.configure(image="", text="Choose a record to view its photo")
            self.record_photo_caption.set("")
            self.next_action_var.set("Choose a saved record. GreenGuard will show a simple review step here.")
            self.model_message_var.set("No saved model suggestion is selected.")
            self.model_classes_var.set("")
            self.observation_var.set("No record selected.")
            self.review_var.set(_REVIEW_LABELS["unreviewed"])
            self.review_note_var.set("")
            return
        self.selected_inspection_id = record["id"]
        self.review_var.set(_REVIEW_LABELS.get(record["review_state"], _REVIEW_LABELS["unreviewed"]))
        self.review_note_var.set(record["review_note"])
        self._show_record_photo(record)
        self.next_action_var.set(self._next_action(record))
        report = record["report"]
        self.model_message_var.set(report.get("message", "No model suggestion is available for this record."))
        classes = []
        for rank, item in enumerate(report.get("top_classes", []), 1):
            label = str(item.get("label", item.get("condition", "class"))).replace("_", " ")
            score = item.get("confidence")
            classes.append(f"{rank}. {label}" + (f" · score {float(score):.1%}" if score is not None else ""))
        self.model_classes_var.set("\n".join(classes))
        date = record["created_at"].replace("T", " ").replace("+00:00", " UTC")
        details = [f"{record['field_name']} · {_CROP_LABELS[record['crop']]} · {date}"]
        if record["row_label"]:
            details.append(f"Row {record['row_label']}")
        if record["row_distance_m"] is not None:
            details.append(f"{record['row_distance_m']:g} m from row start")
        if record["latitude"] is not None:
            details.append(f"Hand-entered location: {record['latitude']:g}, {record['longitude']:g}")
        details.append(record["note"] or "No farmer note added.")
        details.append(f"Farmer status: {_REVIEW_LABELS.get(record['review_state'], record['review_state'])}")
        self.observation_var.set("\n".join(details))
        for record_id, button in self._record_buttons.items():
            selected = record_id == record["id"]
            button.configure(
                background=_COLORS["green_soft"] if selected else _COLORS["white"],
                foreground=_COLORS["green"] if selected else _COLORS["text"],
                font=("Segoe UI", 10, "bold" if selected else "normal"),
            )

    def _show_record_photo(self, record: dict[str, Any]) -> None:
        try:
            from PIL import Image, ImageTk

            path = self.store.photo_path(record)
            with Image.open(path) as opened:
                opened.load()
                image = opened.convert("RGB")
            width, height = image.size
            image.thumbnail((520, 235))
            self.record_photo_tk = ImageTk.PhotoImage(image)
            self.record_photo.configure(image=self.record_photo_tk, text="")
            self.record_photo_caption.set(f"Saved photo · {width} × {height} px")
            image.close()
        except Exception as exc:
            self.record_photo_tk = None
            self.record_photo.configure(image="", text="Saved photo could not be opened")
            self.record_photo_caption.set(f"Photo unavailable ({type(exc).__name__})")

    @staticmethod
    def _next_action(record: dict[str, Any]) -> str:
        state = record["review_state"]
        if state == "resolved":
            return "Marked resolved by you. This is your review status, not model confirmation of plant health."
        if state == "follow_up":
            return "You marked this for follow-up. Revisit the field and record your own observation."
        if state == "check_plant":
            return "You marked this plant to check. Look at the plant in person and note what you observe."
        return "Look at this plant and nearby plants in person, then record your own finding."

    def _show_inspection(self, inspection_id: str) -> None:
        record = self.store.get_inspection(inspection_id)
        if not record:
            self._refresh_inspections()
            return
        self._set_selected_detail(record)

    def save_review(self) -> None:
        if not self.selected_inspection_id:
            self.action_var.set("Choose a saved inspection before saving your review.")
            return
        try:
            state = _REVIEW_VALUES[self.review_var.get()]
            record = self.store.update_review(self.selected_inspection_id, state, self.review_note_var.get())
            self._refresh_inspections(record["id"])
            self._refresh_overview()
            self.action_var.set(f"Your review was saved: {_REVIEW_LABELS[state]}.")
        except Exception as exc:
            messagebox.showerror("Could not save review", str(exc), parent=self.root)

    def view_selected_photo(self) -> None:
        if not self.selected_inspection_id:
            self.action_var.set("Choose a saved record to open its photo.")
            return
        record = self.store.get_inspection(self.selected_inspection_id)
        if record is None:
            self._refresh_inspections()
            return
        try:
            from PIL import Image, ImageTk

            path = self.store.photo_path(record)
            with Image.open(path) as opened:
                opened.load()
                photo = opened.convert("RGB")
            photo.thumbnail((1100, 760))
            dialog = tk.Toplevel(self.root)
            dialog.title("Saved field photo")
            dialog.transient(self.root)
            dialog.geometry("940x700")
            frame = ttk.Frame(dialog, style="App.TFrame", padding=16)
            frame.pack(fill="both", expand=True)
            ttk.Label(
                frame,
                text=f"{record['field_name']} · {_CROP_LABELS[record['crop']]} · {record['created_at']}",
                style="Muted.TLabel",
                wraplength=900,
            ).pack(anchor="w", pady=(0, 9))
            displayed = ImageTk.PhotoImage(photo)
            image_label = ttk.Label(frame, image=displayed, anchor="center")
            image_label.image = displayed
            image_label.pack(fill="both", expand=True)
            photo.close()
        except Exception as exc:
            messagebox.showerror("Could not open saved photo", f"The saved photo could not be read ({type(exc).__name__}).", parent=self.root)

    def delete_selected_inspection(self) -> None:
        if not self.selected_inspection_id:
            self.action_var.set("Choose a saved record before deleting.")
            return
        record = self.store.get_inspection(self.selected_inspection_id)
        if record is None:
            self._refresh_inspections()
            return
        confirmed = messagebox.askyesno(
            "Delete this record?",
            "Delete this one inspection and its saved photo copy? This cannot be undone.",
            parent=self.root,
            icon="warning",
        )
        if not confirmed:
            return
        try:
            self.store.delete_inspection(record["id"])
            self.selected_inspection_id = None
            self._refresh_inspections()
            self._refresh_overview()
            self.action_var.set("That inspection and its local photo copy were deleted.")
        except Exception as exc:
            messagebox.showerror("Could not delete record", str(exc), parent=self.root)

    def export_selected_field(self) -> None:
        if not self.active_field_id:
            self.action_var.set("Choose a field before exporting.")
            return
        field = self.store.get_field(self.active_field_id)
        if field is None:
            self.action_var.set("That field is no longer available.")
            return
        destination = filedialog.asksaveasfilename(
            parent=self.root,
            title="Export this field",
            defaultextension=".zip",
            initialfile=f"GreenGuard_{field['crop']}_field_export.zip",
            filetypes=(("ZIP archive", "*.zip"),),
        )
        if not destination:
            return
        try:
            output = self.store.export_field(field["id"], destination)
            self.action_var.set(f"Field export saved locally: {output.name}")
            messagebox.showinfo("Export ready", f"The selected field was exported to:\n{output}", parent=self.root)
        except Exception as exc:
            messagebox.showerror("Could not export field", str(exc), parent=self.root)

    def close(self) -> None:
        self.closed = True
        if self.current_image is not None:
            self.current_image.close()
            self.current_image = None
        self.root.destroy()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Offline GreenGuard desktop field notebook for local crop-photo review."
    )
    parser.add_argument(
        "--weights",
        type=Path,
        default=None,
        help="Path to an optional local YOLO classification checkpoint (or set GREENGUARD_MODEL_PATH)",
    )
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="Optional app-data directory override (defaults to the per-user GreenGuard folder)",
    )
    args = parser.parse_args()
    model_path = resolve_model_path(args.weights, os.environ.get("GREENGUARD_MODEL_PATH"))
    try:
        root = tk.Tk()
        GreenGuardReviewApp(root, model_path, args.data_dir)
        root.mainloop()
    except Exception as exc:
        raise SystemExit(
            f"GreenGuard could not start ({type(exc).__name__}). Check local Python, Tkinter, Pillow, "
            "and write access to the app-data folder."
        ) from exc


if __name__ == "__main__":
    main()
