import socket, struct, json, time, sys

ADDR = ("127.0.0.1", 8848)
MAGIC = b"\x5a\xa5"

def frame(mtype, payload=b""):
    return MAGIC + bytes([mtype, 0]) + struct.pack("<I", len(payload)) + payload

def send(sock, mtype, payload=b""):
    sock.sendall(frame(mtype, payload))

def recv(sock):
    hdr = b""
    while len(hdr) < 8:
        chunk = sock.recv(8 - len(hdr))
        if not chunk:
            return None, b""
        hdr += chunk
    mtype = hdr[2]
    ln = struct.unpack("<I", hdr[4:8])[0]
    payload = b""
    while len(payload) < ln:
        chunk = sock.recv(ln - len(payload))
        if not chunk:
            break
        payload += chunk
    return mtype, payload

def request(sock, mtype, payload=b""):
    send(sock, mtype, payload)
    t, p = recv(sock)
    return json.loads(p.decode("utf-8")) if p else None

s = socket.create_connection(ADDR, timeout=5)

# INFO (before connect)
r = request(s, 0x03)
print("INFO before connect:", json.dumps(r, ensure_ascii=False))

# CONNECT
r = request(s, 0x01, json.dumps({"port": None}).encode())
print("CONNECT:", json.dumps(r, ensure_ascii=False))

# START STREAM
r = request(s, 0x05, json.dumps({"fps": 15, "bitrate": 2000000}).encode())
print("START_STREAM:", json.dumps(r, ensure_ascii=False))

# Send solid RED frames for 3s
red = bytes([255, 0, 0, 255]) * (320 * 320)
green = bytes([0, 255, 0, 255]) * (320 * 320)
print("streaming RED 3s...")
t0 = time.time()
while time.time() - t0 < 3:
    send(s, 0x07, red)
    time.sleep(1 / 15)
print("streaming GREEN 2s...")
t0 = time.time()
while time.time() - t0 < 2:
    send(s, 0x07, green)
    time.sleep(1 / 15)

# STOP STREAM
r = request(s, 0x06)
print("STOP_STREAM:", json.dumps(r, ensure_ascii=False))

# DISCONNECT
r = request(s, 0x02)
print("DISCONNECT:", json.dumps(r, ensure_ascii=False))

s.close()
print("OK — check the LCD showed RED then GREEN")
