import hashlib
import os
import queue
import threading
import tkinter as tk
from tkinter import filedialog, ttk

EXPECTED = "d82f3f1b6671e6f1256f51b74635446c7211fade4789cb63277b9ef6611894b8"
def rank_predictions(result):
    probs = getattr(result, "probs", None)
    if probs is None:
        raise ValueError("This checkpoint did not return image-classification probabilities.")
    vals = probs.data
    if hasattr(vals, "detach"): vals = vals.detach()
    if hasattr(vals, "cpu"): vals = vals.cpu()
    if hasattr(vals, "tolist"): vals = vals.tolist()
    names = result.names
    if len(vals) == 0: raise ValueError("The model returned no classes.")
    return [(str(names[i]), float(vals[i])) for i in sorted(range(len(vals)), key=lambda n: float(vals[n]), reverse=True)]

def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for data in iter(lambda: f.read(1024 * 1024), b""): h.update(data)
    return h.hexdigest()

class Tester:
    def __init__(self, root):
        self.root = root
        root.title("GreenGuard · best.pt model tester")
        root.geometry("900x670")
        root.minsize(700, 560)
        root.configure(bg="#0b1b12")
        self.model_path = tk.StringVar()
        self.image_path = tk.StringVar()
        self.status = tk.StringVar(value="Choose your best.pt file and a leaf photo.")
        self.identity = tk.StringVar(value="Model not loaded.")
        self.q = queue.Queue()
        self.model = None
        self.loaded_path = None
        self.preview = None
        top = tk.Frame(root, bg="#0b1b12", padx=26, pady=20); top.pack(fill="both", expand=True)
        tk.Label(top, text="GREEN GUARD  /  MODEL LAB", fg="#bbeb87", bg="#0b1b12", font=("Segoe UI", 10, "bold")).pack(anchor="w")
        tk.Label(top, text="Plant photo classifier", fg="#f3f9ee", bg="#0b1b12", font=("Segoe UI", 24, "bold")).pack(anchor="w", pady=(3,2))
        tk.Label(top, text="Run your actual best.pt checkpoint locally on one photo.", fg="#b0cbb1", bg="#0b1b12", font=("Segoe UI", 11)).pack(anchor="w", pady=(0,14))
        panel = tk.Frame(top, bg="#183022", padx=16, pady=14); panel.pack(fill="x")
        for label,var,callback in [("1  MODEL CHECKPOINT", self.model_path, self.choose_model), ("2  PLANT PHOTO", self.image_path, self.choose_image)]:
            tk.Label(panel,text=label,fg="#cbeaa6",bg="#183022",font=("Segoe UI",9,"bold")).pack(anchor="w")
            row=tk.Frame(panel,bg="#183022");row.pack(fill="x",pady=(4,9))
            tk.Entry(row,textvariable=var,font=("Segoe UI",10)).pack(side="left",fill="x",expand=True)
            tk.Button(row,text="Browse",command=callback,padx=14).pack(side="left",padx=(8,0))
        self.run = tk.Button(panel,text="ANALYZE PHOTO",command=self.start,bg="#d1f576",fg="#10210d",font=("Segoe UI",10,"bold"),padx=15,pady=8)
        self.run.pack(anchor="w")
        tk.Label(top,textvariable=self.status,fg="#d2ecb0",bg="#0b1b12",wraplength=800,justify="left").pack(anchor="w",pady=(11,0))
        tk.Label(top,textvariable=self.identity,fg="#93b09a",bg="#0b1b12",wraplength=800,justify="left").pack(anchor="w",pady=(2,9))
        area=tk.Frame(top,bg="#0b1b12");area.pack(fill="both",expand=True)
        self.image_label=tk.Label(area,bg="#12281a",text="Your photo appears here",fg="#a3bea4",width=34);self.image_label.pack(side="left",fill="both",expand=True,padx=(0,12))
        right=tk.Frame(area,bg="#12281a",padx=14,pady=10);right.pack(side="left",fill="both",expand=True)
        tk.Label(right,text="TOP PREDICTIONS",fg="#badb9e",bg="#12281a",font=("Segoe UI",10,"bold")).pack(anchor="w")
        self.output=tk.Text(right,height=10,width=43,bg="#12281a",fg="#f0f9ec",bd=0,font=("Consolas",10),wrap="word");self.output.pack(fill="both",expand=True,pady=8)
        tk.Label(top,text="Whole-image suggestions only. Scores are not confirmed diagnoses, plant counts, or proof of accuracy.",fg="#93b09a",bg="#0b1b12",wraplength=820,justify="left").pack(anchor="w",pady=(10,0))
        default=os.path.join(os.path.dirname(os.path.abspath(__file__)),"best.pt")
        if os.path.isfile(default): self.model_path.set(default)
        root.after(100,self.poll)
    def choose_model(self):
        p=filedialog.askopenfilename(title="Choose best.pt",filetypes=[("PyTorch checkpoint","*.pt"),("All files","*.*")])
        if p:self.model_path.set(p)
    def choose_image(self):
        p=filedialog.askopenfilename(title="Choose a plant photo",filetypes=[("Images","*.jpg *.jpeg *.png *.webp *.bmp"),("All files","*.*")])
        if not p:return
        self.image_path.set(p)
        try:
            from PIL import Image, ImageOps, ImageTk
            with Image.open(p) as f:
                im=ImageOps.exif_transpose(f).convert("RGB")
                im.thumbnail((330,300))
                self.preview=ImageTk.PhotoImage(im)
            self.image_label.configure(image=self.preview,text="")
        except Exception as e:self.status.set("Image preview unavailable: "+str(e))
    def start(self):
        model=self.model_path.get().strip(); photo=self.image_path.get().strip()
        if not os.path.isfile(model) or not os.path.isfile(photo):
            self.status.set("Please select an existing .pt checkpoint and a photo.");return
        self.run.config(state="disabled");self.status.set("Loading model and analyzing photo on CPU. The first run can take a while.")
        threading.Thread(target=self.work,args=(model,photo),daemon=True).start()
    def work(self,path,photo):
        try:
            from ultralytics import YOLO
            identity=sha256(path)
            if self.model is None or self.loaded_path!=path or getattr(self,"loaded_hash",None)!=identity:
                model=YOLO(path,task="classify")
                self.model=model;self.loaded_path=path;self.loaded_hash=identity
            results=self.model.predict(source=photo,device="cpu",verbose=False)
            if len(results)!=1:raise ValueError("Expected one image result.")
            rows=rank_predictions(results[0])
            self.q.put(("ok",identity,rows))
        except Exception as e:self.q.put(("error",str(e)))
    def poll(self):
        try:
            while True:
                msg=self.q.get_nowait()
                self.run.config(state="normal")
                if msg[0]=="error":self.status.set("Could not analyze: "+msg[1]);continue
                _,digest,rows=msg
                self.identity.set("Checkpoint SHA-256: "+digest[:16]+"…  "+("(matches GreenGuard reference)" if digest==EXPECTED else "(different from GreenGuard reference; check your checkpoint)"))
                self.output.delete("1.0","end")
                for i,(name,score) in enumerate(rows[:10],1):
                    self.output.insert("end",f"{i:>2}. {name.replace('_',' ')}\n     {score*100:.2f}%\n\n")
                self.status.set(f"Analysis complete. Showing up to 10 of {len(rows)} whole-image classes.")
        except queue.Empty:pass
        self.root.after(100,self.poll)

if __name__ == "__main__":
    root=tk.Tk();Tester(root);root.mainloop()
