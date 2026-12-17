import socket, struct, json, subprocess, time, sys, os

VIDEO = sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\user\Desktop\for my miniled\ac34aa4407310ad5ec65eb61dc4f9f95.mp4"
FPS = int(sys.argv[2]) if len(sys.argv) > 2 else 56
BITRATE = int(sys.argv[3]) if len(sys.argv) > 3 else 1_000_000
SECONDS = int(sys.argv[4]) if len(sys.argv) > 4 else 15

ADDR = ("127.0.0.1", 8848)
MAGIC = b"\x5a\xa5"
W, H = 320, 320
FRAME = W * H * 4

def frame(mtype, payload=b""):
    return MAGIC + bytes([mtype, 0]) + struct.pack("<I", len(payload)) + payload

def send(s, mtype, payload=b""):
    s.sendall(frame(mtype, payload))

def recv(s):
    h = b""
    while len(h) < 8:
        c = s.recv(8 - len(h))
        if not c:
            return None, b""
        h += c
    ln = struct.unpack("<I", h[4:8])[0]
    p = b""
    while len(p) < ln:
        c = s.recv(ln - len(p))
        if not c:
            break
        p += c
    return h[2], p

def read_exact(f, n):
    buf = b""
    while len(buf) < n:
        c = f.read(n - len(buf))
        if not c:
            return buf
        buf += c
    return buf

s = socket.create_connection(ADDR, timeout=10)
send(s, 0x01, json.dumps({"port": None}).encode())
t, p = recv(s); r = json.loads(p.decode())
print("CONNECT ok:", r["ok"], "| fw:", r["data"].get("firmware") if r["ok"] else r["error"])
if not r["ok"]:
    sys.exit(1)

send(s, 0x05, json.dumps({"fps": FPS, "bitrate": BITRATE}).encode())
t, p = recv(s); print("START_STREAM ok:", json.loads(p.decode())["ok"])

cmd = [
    "ffmpeg", "-hide_banner", "-loglevel", "error",
    "-stream_loop", "-1", "-i", VIDEO,
    "-vf", f"scale={W}:{H}:flags=bilinear,format=rgba,fps={FPS}",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
]
proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
print(f"streaming {os.path.basename(VIDEO)} for {SECONDS}s @{FPS}fps/{BITRATE//1000}kbps — watch the LCD")
t0 = time.time(); n = 0
period = 1.0 / FPS
while time.time() - t0 < SECONDS:
    data = read_exact(proc.stdout, FRAME)
    if len(data) < FRAME:
        break
    send(s, 0x07, data)
    n += 1
    # throttle to target fps (ffmpeg backpressures via the pipe)
    deadline = t0 + (n + 1) * period
    d = deadline - time.time()
    if d > 0:
        time.sleep(d)
print("frames sent:", n)
proc.terminate(); proc.wait()

send(s, 0x06); recv(s)
send(s, 0x02); recv(s)
s.close()
print("done")
