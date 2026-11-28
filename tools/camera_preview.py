"""Display real ESP32-S3 QVGA JPEG and guidance received over USB serial."""
import argparse
import io
import queue
import threading
import time
import tkinter as tk
from tkinter import ttk
import serial
from PIL import Image, ImageTk

MAX_FRAME = 200_000

def receive(port, out, quit_event):
    try:
        with serial.Serial(port, 115200, timeout=2, write_timeout=2) as s:
            time.sleep(2)
            s.reset_input_buffer()
            while not quit_event.is_set():
                s.write(b'F')
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    line = s.readline()
                    if line.startswith(b'GGFRAME,'):
                        break
                    if line.startswith(b'GGFRAME_ERROR'):
                        raise RuntimeError('Camera JPEG conversion failed')
                else:
                    raise RuntimeError('No frame received; check USB CDC and camera serial output')
                fields = line.decode('ascii').strip().split(',')
                if len(fields) != 7:
                    raise RuntimeError('Invalid frame header')
                length, width, height, steering, confidence, green = map(int, fields[1:])
                if not (0 < length <= MAX_FRAME and width == 320 and height == 240):
                    raise RuntimeError('Invalid preview dimensions or image length')
                data = bytearray()
                while len(data) < length:
                    part = s.read(length - len(data))
                    if not part:
                        raise RuntimeError('Incomplete image; restart the preview')
                    data.extend(part)
                with Image.open(io.BytesIO(data)) as image:
                    image.load()
                    if image.size != (width, height):
                        raise RuntimeError('JPEG dimensions do not match header')
                    frame = image.convert('RGB')
                while not out.empty():
                    try: out.get_nowait()
                    except queue.Empty: break
                out.put(('frame', frame, steering, confidence, green))
    except Exception as e:
        out.put(('error', str(e)))

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', required=True, help='Windows COM port, e.g. COM7')
    args = parser.parse_args()
    root = tk.Tk()
    root.title('GreenGuard — live Waveshare preview')
    panel = ttk.Label(root)
    panel.pack(padx=10, pady=10)
    status = ttk.Label(root, text='Waiting for camera…')
    status.pack(padx=10, pady=5)
    note = ttk.Label(root, text='Real camera frame • Steering estimate only • Motors remain disabled')
    note.pack(padx=10, pady=5)
    output = queue.Queue()
    stop = threading.Event()
    threading.Thread(target=receive, args=(args.port, output, stop), daemon=True).start()
    def refresh():
        try:
            while True:
                item = output.get_nowait()
                if item[0] == 'error':
                    status.config(text=item[1])
                else:
                    _, frame, steering, confidence, green = item
                    frame = frame.resize((640, 480), Image.Resampling.NEAREST)
                    panel.image = ImageTk.PhotoImage(frame)
                    panel.config(image=panel.image)
                    status.config(text=f'Steering {steering:+d} / 1000   |   Confidence {confidence} / 1000   |   Green {green} / 1000')
        except queue.Empty:
            pass
        if not stop.is_set(): root.after(40, refresh)
    def close():
        stop.set()
        root.destroy()
    root.protocol('WM_DELETE_WINDOW', close)
    refresh()
    root.mainloop()

if __name__ == '__main__':
    main()
